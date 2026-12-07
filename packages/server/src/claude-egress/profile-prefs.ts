import { isolatedBrowserProfile, syncProfilePrefs as syncGenericProfilePrefs } from "../egress/profile-prefs.ts";

export const isolatedProfile = (dataDir: string) => isolatedBrowserProfile(dataDir, "claude-code");

export function syncProfilePrefs(dir: string, syncLanguage: boolean) {
	return syncGenericProfilePrefs(dir, { syncLanguage });
}
