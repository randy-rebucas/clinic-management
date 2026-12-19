import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { closeDb, getDb } from '@/lib/db';
import { newId } from '@/lib/db/ids';
import {
  clinicSponsorshipPayments,
  clinicSponsorships,
  medicalRepresentativeVisits,
  medicalRepresentatives,
  products,
  repAccessRequests,
  repTenants,
  roles,
  tenants,
  users,
} from '@/lib/db/schema';
import {
  accessRequestExists,
  activateRepPayment,
  aiActionsUsed,
  answerAccessRequest,
  applyRepPaymentRow,
  applyTeamPaymentRow,
  cancelAccessRequest,
  claimDeferredInvite,
  clearTeamInvite,
  countEmailCodeAttempt,
  countReferralUse,
  createAccessRequest,
  createRep,
  createTeamFor,
  deleteTeam,
  findAppSignupByHash,
  findRepByEmail,
  findRepUserForSignIn,
  getClinicRep,
  getOwnRepDoc,
  getRepUser,
  getTeam,
  insertReferralCode,
  inviteRepToTeam,
  joinInvitedTeam,
  linkRepToClinic,
  listAccessRequests,
  listClinicReps,
  loadTeamMe,
  markSignupEmailVerified,
  markSignupPhoneVerified,
  platformRepExtras,
  platformRepPage,
  reserveAiActionRow,
  releaseAiActionRow,
  removeRepFromClinic,
  removeUnpaidRepSignups,
  repByActivationTokenHash,
  repProfileOfUser,
  repSubscriptionState,
  repsByVerifiedPhone,
  referredClinics,
  setActivationToken,
  setTenantReferralIfNone,
  spendActivationToken,
  takeVerifiedSignup,
  teamMembers,
  teamSeats,
  teamSubscriptionState,
  teamVisitsPage,
  updateRep,
  upsertAppSignup,
} from '@/lib/data/reps';
import { resetDb } from './db';

const db = () => getDb();
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

async function tenant(name = 'Clinic') {
  const id = newId();
  await db().insert(tenants).values({ id, name, subdomain: `t${id.slice(-8)}` });
  return id;
}

async function staffUser(tenantId: string, email = `${newId()}@staff.dev`) {
  const roleId = newId();
  await db().insert(roles).values({ id: roleId, name: 'doctor', displayName: 'Doctor', tenantId });
  const id = newId();
  await db().insert(users).values({ id, tenantId, roleId, name: 'Staff', email, password: 'x' });
  return id;
}

/** A rep made the way the app sign-up makes one: a login with this password hash. */
async function signedUpRep(over: Partial<Parameters<typeof createRep>[0]> = {}) {
  const email = `${newId()}@rep.dev`;
  const { row, userId } = await createRep(
    { firstName: 'Rita', lastName: 'Rep', email, phone: '+639170000000', company: 'Pharma Co', ...over },
    { presetPasswordHash: 'hash' }
  );
  return { repId: row.id, userId: userId!, email: row.email, owner: { userId: userId!, tenantId: null } };
}

const repRow = async (id: string) => (await db().select().from(medicalRepresentatives).where(eq(medicalRepresentatives.id, id)))[0];
const userRow = async (id: string) => (await db().select().from(users).where(eq(users.id, id)))[0];

beforeEach(resetDb);
afterAll(closeDb);

describe('creating a rep', () => {
  it('makes a tenant-less rep login with the chosen password, and finds it at sign-in', async () => {
    const { repId, userId, email } = await signedUpRep({ email: '  Rita@Rep.DEV ' });
    expect(email).toBe('rita@rep.dev');
    const u = await userRow(userId);
    expect(u).toMatchObject({ tenantId: null, medicalRepresentativeProfileId: repId, mustSetPassword: false, password: 'hash', status: 'active' });

    const found = await findRepUserForSignIn('rita@rep.dev', null);
    expect(found).toMatchObject({ _id: userId, roleName: 'medical-representative', password: 'hash', tenantId: null });
    const viaUser = await repProfileOfUser(found!);
    expect(viaUser?.id).toBe(repId);
    expect(await getRepUser(userId)).not.toHaveProperty('password');
  });

  it('links an existing tenant-less login with the same email instead of making another', async () => {
    const first = await signedUpRep();
    await db().update(users).set({ medicalRepresentativeProfileId: null }).where(eq(users.id, first.userId));
    await db().delete(medicalRepresentatives).where(eq(medicalRepresentatives.id, first.repId));
    const { row, userId } = await createRep({ firstName: 'Re', lastName: 'Made', email: first.email, phone: '', company: '' });
    expect(userId).toBe(first.userId);
    expect(row.userId).toBe(first.userId);
  });

  it('a held invite is claimed once, with a fresh token on the login', async () => {
    const { row, userId } = await createRep({ firstName: 'Ana', lastName: 'Cruz', email: `${newId()}@rep.dev`, phone: '', company: '', inviteDeferred: true });
    expect((await userRow(userId!)).mustSetPassword).toBe(true);
    const expiresAt = new Date(Date.now() + 3600_000);
    expect(await claimDeferredInvite(row.id, { tokenHash: 'fresh', expiresAt })).toMatchObject({ email: row.email, name: 'Ana Cruz' });
    expect((await userRow(userId!)).inviteTokenHash).toBe('fresh');
    expect(await claimDeferredInvite(row.id, { tokenHash: 'again', expiresAt })).toBeNull();
  });

  it('builds the lean profile shape, with subscription and metrics rebuilt and defaults filled', async () => {
    const { owner, repId } = await signedUpRep();
    const doc = (await getOwnRepDoc(owner))!;
    expect(doc).toMatchObject({
      _id: repId,
      tenantIds: [],
      products: [],
      availability: [],
      performanceMetrics: { totalVisits: 0, completedVisits: 0, cancelledVisits: 0 },
      subscription: { billingCycle: 'monthly', paymentHistory: [] },
      notificationsEnabled: true,
      emailNotifications: true,
      status: 'inactive',
      isActivated: false,
    });
    expect(doc).not.toHaveProperty('activationTokenHash');
    expect(doc).not.toHaveProperty('teamInvite');
  });
});

describe('updating a rep', () => {
  it('a new phone clears phoneVerifiedAt unless the same write sets it; the same phone keeps it', async () => {
    const { repId } = await signedUpRep({ phoneVerifiedAt: day('2026-11-01') });
    await updateRep(repId, { phone: '+639170000000' });
    expect((await repRow(repId)).phoneVerifiedAt).toEqual(day('2026-11-01'));
    expect(await repsByVerifiedPhone(['+639170000000'])).toHaveLength(1);

    await updateRep(repId, { phone: '+639171111111', firstName: undefined });
    const r = await repRow(repId);
    expect(r.phone).toBe('+639171111111');
    expect(r.firstName).toBe('Rita');
    expect(r.phoneVerifiedAt).toBeNull();
    expect(await repsByVerifiedPhone(['+639171111111'])).toHaveLength(0);

    await updateRep(repId, { phone: '+639172222222', phoneVerifiedAt: day('2026-12-01') });
    expect((await repRow(repId)).phoneVerifiedAt).toEqual(day('2026-12-01'));
  });
});

describe('a clinic’s reps', () => {
  it('lists, links and removes; a never-activated rep with no clinic left is switched off with its login', async () => {
    const a = await tenant('A');
    const b = await tenant('B');
    const one = await signedUpRep({ tenantIds: [a], firstName: 'Zed', company: 'Acme' });
    const two = await signedUpRep({ tenantIds: [a, b], firstName: 'Amy' });
    await db().update(medicalRepresentatives).set({ status: 'active' }).where(eq(medicalRepresentatives.id, one.repId));

    const all = await listClinicReps(a, { skip: 0, limit: 50 });
    expect(all.total).toBe(2);
    expect(all.docs[0].userId).toMatchObject({ _id: expect.any(String), email: expect.any(String), status: 'active' });
    expect((await listClinicReps(a, { search: 'acm', skip: 0, limit: 50 })).docs.map((d) => d._id)).toEqual([one.repId]);
    expect((await listClinicReps(b, { skip: 0, limit: 50 })).docs.map((d) => d._id)).toEqual([two.repId]);
    expect((await getClinicRep(b, one.repId))).toBeNull();
    expect((await findRepByEmail(two.email))?.tenantIds.sort()).toEqual([a, b].sort());

    // Shared rep: leaving one clinic keeps it on.
    expect(await removeRepFromClinic(a, two.repId)).toEqual({ deactivatedUserId: null });
    // Last clinic, never activated: off, with the login.
    expect(await removeRepFromClinic(a, one.repId)).toEqual({ deactivatedUserId: one.userId });
    expect((await repRow(one.repId)).status).toBe('inactive');
    expect((await userRow(one.userId)).status).toBe('inactive');
    expect(await removeRepFromClinic(a, one.repId)).toBeNull();
  });

  it('an activated rep keeps the account after its last clinic', async () => {
    const a = await tenant();
    const r = await signedUpRep({ tenantIds: [a] });
    await activateRepPayment(r.repId, { reference: 'pay_1', method: 'paymongo:card', amount: 499 });
    expect(await removeRepFromClinic(a, r.repId)).toEqual({ deactivatedUserId: null });
    expect((await repRow(r.repId)).status).toBe('active');
  });
});

describe('clinic access requests', () => {
  it('one pending per clinic and rep; approve links the rep; answered requests are closed', async () => {
    const clinic = await tenant('Sunrise');
    const admin = await staffUser(clinic);
    const r = await signedUpRep();
    const req = await createAccessRequest({ tenantId: clinic, repId: r.repId, userId: r.userId, repName: 'Rita Rep', repCompany: 'Pharma Co', message: 'Hi' });
    expect(req).not.toBeNull();
    expect(await createAccessRequest({ tenantId: clinic, repId: r.repId, userId: r.userId, repName: 'Rita Rep' })).toBeNull();
    expect(await accessRequestExists(clinic, r.repId, 'pending')).toBe(true);

    const listed = await listAccessRequests(clinic, 'pending', { skip: 0, limit: 50 });
    expect(listed.total).toBe(1);
    expect(listed.counts).toEqual({ pending: 1 });
    expect(listed.requests[0]).toMatchObject({ _id: req!.id, status: 'pending', medicalRepresentativeId: { _id: r.repId, firstName: 'Rita' } });
    expect(listed.requests[0]).not.toHaveProperty('userId');

    expect(await answerAccessRequest(clinic, req!.id, 'approve', admin)).toEqual({ ok: true, repId: r.repId });
    expect(await getClinicRep(clinic, r.repId)).not.toBeNull();
    expect(await answerAccessRequest(clinic, req!.id, 'decline', admin)).toEqual({ ok: false, reason: 'closed' });
    expect(await answerAccessRequest(clinic, newId(), 'decline', admin)).toEqual({ ok: false, reason: 'missing' });
  });

  it('a decline is remembered from when it was answered; a rep can withdraw a pending one', async () => {
    const clinic = await tenant();
    const admin = await staffUser(clinic);
    const r = await signedUpRep();
    const req = await createAccessRequest({ tenantId: clinic, repId: r.repId, userId: r.userId, repName: 'Rita' });
    await answerAccessRequest(clinic, req!.id, 'decline', admin, 'Not now');
    expect(await accessRequestExists(clinic, r.repId, 'declined', new Date(Date.now() - 60_000))).toBe(true);
    expect(await accessRequestExists(clinic, r.repId, 'declined', new Date(Date.now() + 60_000))).toBe(false);
    expect((await db().select().from(repAccessRequests).where(eq(repAccessRequests.id, req!.id)))[0].clinicNote).toBe('Not now');

    await createAccessRequest({ tenantId: clinic, repId: r.repId, userId: r.userId, repName: 'Rita' });
    expect(await cancelAccessRequest(clinic, r.userId)).toBe(true);
    expect(await cancelAccessRequest(clinic, r.userId)).toBe(false);
  });
});

describe('teams', () => {
  it('create, invite, join, seats, and close', async () => {
    const boss = await signedUpRep();
    const member = await signedUpRep();
    await activateRepPayment(member.repId, { reference: 'p', method: 'm', amount: 1 });

    const team = (await createTeamFor(boss.repId, boss.userId, 'North'))!;
    expect(team).toMatchObject({ name: 'North', managerUserIds: [boss.userId] });
    expect(await createTeamFor(boss.repId, boss.userId, 'Again')).toBeNull();
    expect((await loadTeamMe(boss.owner))?.teamId).toBe(team._id);

    expect(await inviteRepToTeam(member.email, team._id, boss.userId)).toEqual({ userId: member.userId, notificationsEnabled: true });
    // A second invite while one is pending doesn't land.
    expect(await inviteRepToTeam(member.email, team._id, boss.userId)).toBeNull();
    expect((await loadTeamMe(member.owner))?.teamInvite).toMatchObject({ teamId: team._id, invitedBy: boss.userId });
    expect(await joinInvitedTeam(member.repId, team._id)).toBe(true);
    expect(await joinInvitedTeam(member.repId, team._id)).toBe(false);
    expect((await teamMembers(team._id)).map((m) => m._id).sort()).toEqual([boss.repId, member.repId].sort());

    expect(await teamSeats(team._id)).toEqual({ seats: 0, expiresAt: null, members: 2 });
    const until = day('2027-01-01');
    expect(await applyTeamPaymentRow(team._id, { paymentId: 'pt1', amount: 800, seats: 3, billingCycle: 'monthly', expiresAt: until, paidAt: new Date() })).toBe(true);
    expect(await applyTeamPaymentRow(team._id, { paymentId: 'pt1', amount: 800, seats: 3, billingCycle: 'monthly', expiresAt: until, paidAt: new Date() })).toBe(false);
    expect(await teamSeats(team._id)).toEqual({ seats: 3, expiresAt: until, members: 2 });
    expect(await teamSubscriptionState(team._id, 'pt1')).toMatchObject({ paid: true });

    await deleteTeam(team._id);
    expect(await getTeam(team._id)).toBeNull();
    expect((await repRow(member.repId)).teamId).toBeNull();
  });

  it('clearTeamInvite only drops an invite to the team given', async () => {
    const boss = await signedUpRep();
    const other = await signedUpRep();
    await activateRepPayment(other.repId, { reference: 'p', method: 'm', amount: 1 });
    const team = (await createTeamFor(boss.repId, boss.userId, 'T'))!;
    await inviteRepToTeam(other.email, team._id, boss.userId);
    expect(await clearTeamInvite(other.repId, newId())).toBe(false);
    expect(await clearTeamInvite(other.repId, team._id)).toBe(true);
    expect((await repRow(other.repId)).teamInviteTeamId).toBeNull();
  });

  it('team visits leave private fields out', async () => {
    const r = await signedUpRep();
    const clinic = await tenant();
    await db().insert(medicalRepresentativeVisits).values({
      id: newId(),
      userId: r.userId,
      medicalRepresentativeId: r.repId,
      clinicId: clinic,
      clinicName: 'C',
      clinicLocation: 'L',
      purpose: 'Detailing',
      date: day('2026-11-20'),
      time: '09:00',
      notes: 'private',
    } as any);
    const page = await teamVisitsPage([r.userId], { from: day('2026-11-01'), skip: 0, limit: 10 });
    expect(page.total).toBe(1);
    expect(page.visits[0]).toMatchObject({ userId: r.userId, purpose: 'Detailing' });
    expect(page.visits[0]).not.toHaveProperty('notes');
    expect((await teamVisitsPage([r.userId], { status: 'completed', skip: 0, limit: 10 })).total).toBe(0);
  });
});

describe('billing and activation', () => {
  it('a rep payment applies once and moves the subscription', async () => {
    const r = await signedUpRep();
    const until = day('2026-12-10');
    expect(await repSubscriptionState(r.repId, 'pay_1')).toEqual({ expiresAt: null, plan: null, paid: false });
    expect(await applyRepPaymentRow(r.repId, { paymentId: 'pay_1', amount: 399, billingCycle: 'monthly', plan: 'pro', expiresAt: until, paidAt: new Date() })).toBe(true);
    expect(await applyRepPaymentRow(r.repId, { paymentId: 'pay_1', amount: 399, billingCycle: 'monthly', plan: 'pro', expiresAt: until, paidAt: new Date() })).toBe(false);
    expect(await repSubscriptionState(r.repId, 'pay_1')).toEqual({ expiresAt: until, plan: 'pro', paid: true });
    const doc = (await getOwnRepDoc(r.owner))!;
    expect(doc.subscription).toMatchObject({ plan: 'pro', expiresAt: until, lastPaymentId: 'pay_1', paymentHistory: [{ paymentId: 'pay_1', plan: 'pro' }] });
  });

  it('activation payment applies once; the activation pass is spent once', async () => {
    const r = await signedUpRep();
    expect(await activateRepPayment(r.repId, { reference: 'act', method: 'paymongo:card', amount: 499 })).toBe(true);
    expect(await activateRepPayment(r.repId, { reference: 'act', method: 'paymongo:card', amount: 499 })).toBe(false);
    expect(await repRow(r.repId)).toMatchObject({ isActivated: true, status: 'active', paymentStatus: 'completed', paymentReference: 'act' });

    await setActivationToken(r.repId, 'h1', new Date(Date.now() + 60_000));
    expect((await repByActivationTokenHash('h1'))?.id).toBe(r.repId);
    expect(await spendActivationToken(r.repId, 'h1')).toBe(true);
    expect(await spendActivationToken(r.repId, 'h1')).toBe(false);
    await setActivationToken(r.repId, 'h2', new Date(Date.now() - 1));
    expect(await repByActivationTokenHash('h2')).toBeNull();
  });
});

describe('AI allowance', () => {
  it('reserves up to the limit per month, and gives back', async () => {
    const r = await signedUpRep();
    expect(await reserveAiActionRow(r.userId, '2026-11', 2, 'visitNote')).toBe(true);
    expect(await reserveAiActionRow(r.userId, '2026-11', 2, 'visitBrief')).toBe(true);
    expect(await reserveAiActionRow(r.userId, '2026-11', 2, 'visitNote')).toBe(false);
    expect(await aiActionsUsed(r.userId, '2026-11')).toBe(2);
    await releaseAiActionRow(r.userId, '2026-11', 'visitNote');
    expect(await aiActionsUsed(r.userId, '2026-11')).toBe(1);
    expect(await aiActionsUsed(r.userId, '2026-12')).toBe(0);
  });
});

describe('app sign-up', () => {
  const fields = { firstName: 'Ana', lastName: 'Cruz', company: 'Acme' };

  it('counts email-code guesses, verifies once, and is spent once', async () => {
    const later = new Date(Date.now() + 600_000);
    await upsertAppSignup('ana@x.dev', { tokenHash: 't1', fields, phoneE164: '+639170000000', emailCodeHash: 'c1', emailCodeExpiresAt: later, expiresAt: later, decoy: false });
    const s = (await findAppSignupByHash('t1'))!;
    expect(s).not.toHaveProperty('emailCodeHash');
    expect(await countEmailCodeAttempt(s._id, 2)).toBe('c1');
    expect(await countEmailCodeAttempt(s._id, 2)).toBe('c1');
    expect(await countEmailCodeAttempt(s._id, 2)).toBeNull();

    expect(await takeVerifiedSignup('t1')).toBeNull();
    expect(await markSignupEmailVerified(s._id)).toBe(true);
    expect(await markSignupEmailVerified(s._id)).toBe(false);
    await markSignupPhoneVerified(s._id);
    expect((await takeVerifiedSignup('t1'))?.email).toBe('ana@x.dev');
    expect(await takeVerifiedSignup('t1')).toBeNull();
  });

  it('starting again resets the sign-up', async () => {
    const later = new Date(Date.now() + 600_000);
    await upsertAppSignup('ana@x.dev', { tokenHash: 't1', fields, phoneE164: '+63917', emailCodeHash: 'c1', emailCodeExpiresAt: later, expiresAt: later, decoy: true });
    await markSignupEmailVerified((await findAppSignupByHash('t1'))!._id);
    await upsertAppSignup('ana@x.dev', { tokenHash: 't2', fields, phoneE164: '+63917', emailCodeHash: 'c2', emailCodeExpiresAt: later, expiresAt: later, decoy: false });
    expect(await findAppSignupByHash('t1')).toBeNull();
    expect(await findAppSignupByHash('t2')).toMatchObject({ emailVerifiedAt: null, decoy: null, emailCodeAttempts: 0 });
  });
});

describe('referral codes', () => {
  it('counts uses up to the limit; the first referrer sticks; clinics list newest referral first', async () => {
    const r = await signedUpRep();
    const code = (await insertReferralCode({ code: 'REP-AAAAAA', repId: r.repId, source: 'rep', createdBy: 'rep', maxUses: 1 } as any))!;
    expect(await insertReferralCode({ code: 'REP-BBBBBB', repId: r.repId, source: 'rep', createdBy: 'rep' } as any)).toBeNull(); // one active personal code
    expect(await countReferralUse(code.id)).toBe(true);
    expect(await countReferralUse(code.id)).toBe(false);

    const early = await tenant('Early');
    const late = await tenant('Late');
    await setTenantReferralIfNone(early, { codeId: code.id, code: code.code, repId: r.repId, at: day('2026-11-01') });
    await setTenantReferralIfNone(late, { codeId: code.id, code: code.code, repId: r.repId, at: day('2026-11-10') });
    await setTenantReferralIfNone(late, { codeId: code.id, code: 'OTHER', repId: r.repId, at: day('2026-11-20') });
    const { clinics, total } = await referredClinics(r.repId);
    expect(total).toBe(2);
    expect(clinics.map((c) => c.name)).toEqual(['Late', 'Early']);
    expect(clinics[0].at).toEqual(day('2026-11-10'));
  });
});

describe('unpaid sign-up cleanup', () => {
  it('removes old abandoned checkouts with their login, keeps anything in use', async () => {
    const old = day('2026-10-01');
    const before = day('2026-11-01');
    const mk = async () => {
      const r = await signedUpRep();
      await db().update(medicalRepresentatives).set({ paymentAmount: 499, createdAt: old }).where(eq(medicalRepresentatives.id, r.repId));
      return r;
    };
    const gone = await mk();
    const withProduct = await mk();
    const linked = await mk();
    const fresh = await signedUpRep();
    await db().update(medicalRepresentatives).set({ paymentAmount: 499 }).where(eq(medicalRepresentatives.id, fresh.repId));
    const clinic = await tenant();
    await linkRepToClinic(linked.repId, clinic);
    await db().insert(products).values({
      id: newId(),
      userId: withProduct.userId,
      medicalRepresentativeId: withProduct.repId,
      name: 'P',
      category: 'C',
      manufacturer: 'M',
      description: 'D',
      packaging: 'Box',
      expiryDate: day('2027-01-01'),
    } as any);

    expect(await removeUnpaidRepSignups(before, 50)).toEqual({ deleted: 1, kept: 1 });
    expect(await repRow(gone.repId)).toBeUndefined();
    expect(await userRow(gone.userId)).toBeUndefined();
    expect(await repRow(withProduct.repId)).toBeDefined();
    expect(await repRow(linked.repId)).toBeDefined();
    expect(await repRow(fresh.repId)).toBeDefined();
    expect((await db().select().from(repTenants)).length).toBe(1);
  });
});

describe('platform console', () => {
  it('pages reps by state with counts and monthly sign-ups', async () => {
    const a = await signedUpRep({ firstName: 'Ana' });
    await signedUpRep({ firstName: 'Ben' });
    await activateRepPayment(a.repId, { reference: 'p', method: 'm', amount: 1 });
    const page = await platformRepPage(
      { state: 'active', page: 1, pageSize: 25, sort: 'name', since: day('2020-01-01') },
      ['active', 'awaiting', 'inactive', 'on-leave']
    );
    expect(page.total).toBe(1);
    expect(page.rows.map((r) => r.id)).toEqual([a.repId]);
    expect(page.counts).toEqual([1, 1, 0, 0]);
    expect([...page.signups.values()].reduce((x, y) => x + y, 0)).toBe(2);
  });

  it('counts each sponsorship\'s own payments and names its clinic', async () => {
    const t = await tenant('Sunrise Clinic');
    const admin = await staffUser(t);
    const r = await signedUpRep();
    const sid = newId();
    await db().insert(clinicSponsorships).values({
      id: sid,
      tenantId: t,
      repId: r.repId,
      repUserId: r.userId,
      initiatedBy: 'clinic',
      initiatedByUserId: admin,
      status: 'accepted',
    });
    await db().insert(clinicSponsorshipPayments).values(
      [1, 2].map((position) => ({ id: newId(), sponsorshipId: sid, position, orderId: `o${position}`, paymentId: `p${position}`, months: 1, amount: 2500 }))
    );
    const extras = await platformRepExtras(await repRow(r.repId), day('2020-01-01'));
    expect(extras.sponsorships).toEqual([expect.objectContaining({ id: sid, clinic: 'Sunrise Clinic', payments: 2 })]);
  });

  it('leaves the photo out of the list pages', async () => {
    const a = await signedUpRep({ firstName: 'Ana' });
    await db().update(medicalRepresentatives).set({ profileImage: 'data:image/png;base64,AAAA' }).where(eq(medicalRepresentatives.id, a.repId));
    const page = await platformRepPage(
      { state: 'awaiting', page: 1, pageSize: 25, sort: 'name', since: day('2020-01-01') },
      ['active', 'awaiting', 'inactive', 'on-leave']
    );
    expect(page.rows[0].id).toBe(a.repId);
    expect(page.rows[0].profileImage).toBeNull();
  });
});
