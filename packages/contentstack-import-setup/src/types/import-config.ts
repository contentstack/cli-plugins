import { Modules, Context } from '.';
import DefaultConfig from './default-config';

export interface ExternalConfig {
  source_stack?: string;
  data: string;
  fetchConcurrency: number;
  writeConcurrency: number;
  email?: string;
  password?: string;
}

export default interface ImportConfig extends DefaultConfig, ExternalConfig {
  context?: Context;
  cliLogsPath?: string;
  contentDir: string;
  data: string;
  management_token?: string;
  apiKey: string;
  forceStopMarketplaceAppsPrompt: boolean;
  auth_token?: string;
  contentTypes?: string[];
  branches?: branch[];
  branchEnabled?: boolean;
  branchDir?: string;
  branchAlias?: string;
  moduleName?: Modules;
  master_locale: masterLocale;
  headers?: {
    api_key: string;
    access_token?: string;
    authtoken?: string;
    'X-User-Agent': string;
  };
  access_token?: string;
  isAuthenticated?: boolean;
  target_stack?: string;
  masterLocale: masterLocale;
  backupConcurrency?: number;
  authtoken?: string;
  destinationStackName?: string;
  org_uid?: string;
  stackName?: string;
  branchName: string;
  selectedModules: Modules[];
  useBackedupDir?: string;
  backupDir: string;
  createBackupDir?: string;
  region: any;
  authenticationMethod?: string;
  /** Set when export layout is Asset Management (`spaces/` + stack settings key `am_v2`). */
  csAssetsEnabled?: boolean;
  /** AM 2.0 base URL from region / detection (`detectAssetManagementExportFromContentDir`). */
  csAssetsUrl?: string;
  /** Requests are spaced by the core's request pacer, so batches need no fixed wait. Set to false to go back to batches. */
  paceRequests?: boolean;
}

type branch = {
  uid: string;
  source: string;
};

type masterLocale = {
  code: string;
};
