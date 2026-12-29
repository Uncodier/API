// Deployment-wide defaults, not authorization. Explicit malformed values fail closed.
const enabled = (value: string | undefined) => value === undefined || value === 'true';

export const hrAdminAssistantEnabled = () => enabled(process.env.HR_ADMIN_ASSISTANT_ENABLED);
export const recruitmentEnabled = () => hrAdminAssistantEnabled() && enabled(process.env.RECRUITMENT_ASSISTANT_ENABLED);
export const hrOnboardEnabled = () => hrAdminAssistantEnabled() && enabled(process.env.HR_ONBOARD_ASSISTANT_ENABLED);
export const salesContractsEnabled = () => enabled(process.env.SALES_CONTRACTS_ASSISTANT_ENABLED);
export const draftsEnabled = () => enabled(process.env.ASSISTANT_DRAFT_WRITES_ENABLED);