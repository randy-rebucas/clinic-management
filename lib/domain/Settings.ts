/**
 * Settings constants and types, without Mongoose: shared by the Postgres data layer, the routes and
 * models/Settings.ts (kept for the Mongo scripts until the cutover copy).
 */

export interface IBusinessHours {
  day: 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday';
  open: string; // HH:mm format
  close: string; // HH:mm format
  closed: boolean;
}

export interface ISettings {
  // Tenant reference for multi-tenant support
  tenantId?: string;
  
  // Clinic Information
  clinicName: string;
  clinicAddress: string;
  clinicPhone: string;
  clinicEmail: string;
  clinicWebsite?: string;
  taxId?: string;
  licenseNumber?: string;
  ptr?: string;

  // Business Hours
  businessHours: IBusinessHours[];

  // Appointment Settings
  appointmentSettings: {
    defaultDuration: number; // minutes
    reminderHoursBefore: number[]; // e.g., [24, 2] for 24 hours and 2 hours before
    allowOnlineBooking: boolean;
    /** Patients may book video visits from the app (also needs the teleconsult plan feature). */
    teleconsultBooking: boolean;
    requireConfirmation: boolean;
    maxAdvanceBookingDays: number;
    minAdvanceBookingHours: number;
  };

  // Communication Settings
  communicationSettings: {
    smsEnabled: boolean;
    emailEnabled: boolean;
    appointmentReminders: boolean;
    labResultNotifications: boolean;
    invoiceReminders: boolean;
  };

  // Invoice/Billing Settings
  billingSettings: {
    currency: string;
    taxRate: number; // percentage
    paymentTerms: number; // days
    lateFeePercentage: number; // percentage
    invoicePrefix: string;
    allowPartialPayments: boolean;
  };

  // Queue Settings
  queueSettings: {
    enableQueue: boolean;
    autoAssignRooms: boolean;
    estimatedWaitTimeMinutes: number;
    displayQueuePublicly: boolean;
    /** Patients may check themselves in from the eMCR app by scanning the clinic check-in QR. */
    patientSelfCheckIn: boolean;
    /** YouTube video ids the waiting-room screen plays (lib/queue-media.ts). */
    displayVideos: string[];
    /** Ad image addresses the waiting-room screen shows. */
    displayAds: string[];
    /**
     * Every ad image stored on Cloudinary for the clinic, shown or not yet saved, with its size:
     * counted in storage use, and removed from Cloudinary once it leaves displayAds. Written by
     * the ad upload route and the settings route only, never from the settings form.
     */
    displayAdFiles?: { url: string; bytes: number; uploadedAt: Date }[];
    /** How much of a patient's name the waiting-room screen shows. */
    displayNames: 'first-initial' | 'initials' | 'number';
    /** Group the waiting-room screen by doctor. */
    displayByDoctor: boolean;
    /** A message scrolling along the bottom of the waiting-room screen. */
    displayTicker: string;
  };

  // General Settings
  generalSettings: {
    timezone: string;
    dateFormat: string;
    timeFormat: '12h' | '24h';
    itemsPerPage: number;
    enableAuditLog: boolean;
    sessionTimeoutMinutes: number;
  };

  // Integration Settings
  integrationSettings: {
    twilioEnabled: boolean;
    smtpEnabled: boolean;
  };

  // Automation Settings
  automationSettings: {
    autoInvoiceGeneration: boolean;
    autoPaymentReminders: boolean;
    autoLowStockAlerts: boolean;
    autoLabNotifications: boolean;
    autoExpiryMonitoring: boolean;
    autoAppointmentConfirmation: boolean;
    autoPrescriptionRefills: boolean;
    autoFollowupScheduling: boolean;
    autoDailyReports: boolean;
    autoWelcomeMessages: boolean;
    autoVisitSummaries: boolean;
    autoNoShowHandling: boolean;
    autoWaitlistManagement: boolean;
    autoBirthdayGreetings: boolean;
    autoHealthReminders: boolean;
    autoFeedbackCollection: boolean;
    autoRecurringAppointments: boolean;
    autoMedicationAdherence: boolean;
    autoBroadcastMessaging: boolean;
    autoPeriodicReports: boolean;
    autoStaffPerformanceReports: boolean;
    autoInsuranceVerification: boolean;
    autoQueueOptimization: boolean;
    autoCallNextPatient: boolean;
    autoDataRetention: boolean;
    autoSmartAssignment: boolean;
    autoInventoryReordering: boolean;
    autoPrescriptionExpiryWarnings: boolean;
    autoDocumentExpiryTracking: boolean;
    autoCancellationPolicies: boolean;
    autoFrontDeskCatchUp: boolean;
  };

  // Display Settings
  displaySettings: {
    theme: 'light' | 'dark' | 'auto';
    sidebarCollapsed: boolean;
    showNotifications: boolean;
  };

  // Prescription Settings
  prescriptionDigitalSignatureEnabled?: boolean;
  prescriptionPaperSize?: 'A5' | 'A4';

  // PhilHealth claims (lib/philhealth.ts)
  philhealthSettings?: { enabled: boolean; hciAccreditationNo: string; filingDays: number };

  // BIR invoicing (lib/bir.ts)
  birSettings?: {
    enabled: boolean;
    regime: 'vat' | 'non_vat';
    vatRate: number;
    pricesIncludeVat: boolean;
    professionalFeeVatClass: 'vatable' | 'exempt' | 'zero_rated';
    registeredName?: string;
    branchCode: string;
    permitNumber?: string;
    permitIssuedOn?: string;
    serialPrefix?: string;
    serialStart: number;
    serialEnd: number;
  };

  // Medical-rep visiting hours (lib/rep-visit-rules.ts; read through normalizeRepVisitSettings)
  repVisitSettings?: unknown;

  createdAt: Date;
  updatedAt: Date;
}
