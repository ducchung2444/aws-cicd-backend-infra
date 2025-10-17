import * as dotenv from 'dotenv';
dotenv.config();

export const ACCOUNT = process.env.ACCOUNT ?? "";
export const REGION = process.env.REGION ?? "";
export const CODESTAR_CONNECTION_ARN = process.env.CODESTAR_CONNECTION_ARN ?? "";
