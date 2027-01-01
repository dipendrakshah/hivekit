/**
 * Connector credentials — vault first, then environment.
 *
 * Settings writes (`req.connector.set`) are still a later stream, so operators
 * can seed the same refs the vault will hold, or pass the env names below.
 * Values are registered with the redactor at read time and never logged.
 */
import type { Vault } from "./vault";

export interface SecretSource {
  vault?: Vault;
  env?: NodeJS.ProcessEnv;
  redactor?: { register(secret: string): void };
}

export async function readSecret(
  src: SecretSource,
  vaultRef: string,
  envNames: readonly string[],
): Promise<string | null> {
  if (src.vault) {
    const fromVault = await src.vault.get(vaultRef);
    if (fromVault) {
      src.redactor?.register(fromVault);
      return fromVault;
    }
  }
  const env = src.env ?? process.env;
  for (const name of envNames) {
    const v = env[name];
    if (v) {
      src.redactor?.register(v);
      return v;
    }
  }
  return null;
}

export const X_VAULT = {
  consumer_key: "x.consumer_key",
  consumer_secret: "x.consumer_secret",
  access_token_key: "x.access_token_key",
  access_token_secret: "x.access_token_secret",
} as const;

export const EMAIL_VAULT = {
  user: "email.user",
  app_password: "email.app_password",
} as const;

export const SITE_VAULT = {
  deploy_key: "site.deploy_key",
} as const;
