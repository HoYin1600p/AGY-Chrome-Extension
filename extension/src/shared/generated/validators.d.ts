// GENERATED FILE - DO NOT EDIT.
// Source: protocol/schema/*.json via scripts/generate-ts-protocol.mjs
// Run `npm run codegen:ts` to regenerate.

export interface ValidationErrorObject {
  instancePath?: string;
  schemaPath?: string;
  keyword?: string;
  params?: Record<string, unknown>;
  message?: string;
}

export interface StandaloneValidator {
  (data: unknown): boolean;
  errors?: ValidationErrorObject[] | null;
}

export const validateEnvelopeInput: StandaloneValidator;
export const validateEnvelopeOutput: StandaloneValidator;
export const validateCommandsInput: StandaloneValidator;
export const validateCommandsOutput: StandaloneValidator;
export const validateSettings: StandaloneValidator;
export const validateApprovalPendingDetails: StandaloneValidator;
