/**
 * Company registration requests (Pvt Ltd, LLP, OPC, …) arrive from the
 * app as type 'custom' with details.source set to this. The email and
 * GET /admin/requests?kind=registration use it to tell them apart.
 * The app sends the same string, so keep the two in step.
 */
export const REGISTRATION_SOURCE = 'Company Registration';
