const fs = require('fs');
const path = require('path');
const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withGradleProperties,
} = require('expo/config-plugins');

const NETWORK_SECURITY_CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <!-- Enforce HTTPS globally so Android security scanners do not flag broad cleartext traffic -->
  <base-config cleartextTrafficPermitted="false">
    <trust-anchors>
      <certificates src="system" />
    </trust-anchors>
  </base-config>
  <!-- Allow local loopback only for on-device debugging / local services -->
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
</network-security-config>
`;

const STRIPPED_PERMISSIONS = new Set([
  'android.permission.SYSTEM_ALERT_WINDOW',
  'android.permission.REQUEST_INSTALL_PACKAGES',
]);

const SIGNING_MARKER = 'GRABBIT_UPLOAD_STORE_FILE';

/**
 * Signs release builds with the GRabbit upload key when CI provides it through environment
 * variables (GRABBIT_UPLOAD_STORE_FILE, _STORE_PASSWORD, _KEY_ALIAS, _KEY_PASSWORD). Without
 * them a release build falls back to the public debug key, which is fine for local testing but
 * must never be published: anyone holding that key can sign an "update" Android will accept.
 * The release workflow refuses to publish an APK signed with the debug key.
 */
function addReleaseSigning(gradle) {
  if (gradle.includes(SIGNING_MARKER)) return gradle;

  const releaseConfig = `
        release {
            def grabbitStore = System.getenv('GRABBIT_UPLOAD_STORE_FILE')
            if (grabbitStore) {
                storeFile file(grabbitStore)
                storePassword System.getenv('GRABBIT_UPLOAD_STORE_PASSWORD')
                keyAlias System.getenv('GRABBIT_UPLOAD_KEY_ALIAS')
                keyPassword System.getenv('GRABBIT_UPLOAD_KEY_PASSWORD')
            }
        }`;
  const signingStart = gradle.indexOf('signingConfigs {');
  if (signingStart === -1) throw new Error('withAndroidFixes: app/build.gradle has no signingConfigs block');
  const insertAt = signingStart + 'signingConfigs {'.length;
  let out = gradle.slice(0, insertAt) + releaseConfig + gradle.slice(insertAt);

  const buildTypes = out.indexOf('buildTypes {');
  const releaseType = buildTypes === -1 ? -1 : out.indexOf('release {', buildTypes);
  const debugSigning = 'signingConfig signingConfigs.debug';
  const target = releaseType === -1 ? -1 : out.indexOf(debugSigning, releaseType);
  if (target === -1) throw new Error('withAndroidFixes: release build type has no signingConfig to replace');
  out =
    out.slice(0, target) +
    "signingConfig System.getenv('GRABBIT_UPLOAD_STORE_FILE') ? signingConfigs.release : signingConfigs.debug" +
    out.slice(target + debugSigning.length);
  return out;
}


/**
 * Expo Config Plugin to ensure maximum compatibility & clean Android security posture:
 * 1. Sets expo.useLegacyPackaging=true so native .so libraries are compressed and extracted
 *    via android:extractNativeLibs="true" (prevents UnsatisfiedLinkError & MIUI installer failures).
 * 2. Enforces HTTPS globally via network_security_config.xml (only allowing cleartext on localhost/127.0.0.1)
 *    instead of android:usesCleartextTraffic="true" which triggers Android security warnings.
 * 3. Strips SYSTEM_ALERT_WINDOW and REQUEST_INSTALL_PACKAGES (dropper heuristic triggers on Play Protect / MIUI / Samsung)
 *    and scopes WRITE_EXTERNAL_STORAGE to maxSdkVersion="29".
 * 4. Signs release builds with the GRabbit upload key from the environment (see addReleaseSigning).
 */
module.exports = function withAndroidFixes(config) {
  config = withGradleProperties(config, (mod) => {
    const props = mod.modResults;
    const existing = props.find(
      (item) => item.type === 'property' && item.key === 'expo.useLegacyPackaging'
    );
    if (existing) {
      existing.value = 'true';
    } else {
      props.push({
        type: 'property',
        key: 'expo.useLegacyPackaging',
        value: 'true',
      });
    }
    return mod;
  });

  config = withDangerousMod(config, [
    'android',
    async (mod) => {
      const xmlDir = path.join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res', 'xml');
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, 'network_security_config.xml'), NETWORK_SECURITY_CONFIG_XML, 'utf8');
      return mod;
    },
  ]);

  config = withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;

    // Strip high-risk permissions that trigger Play Protect / MIUI / Samsung Security warnings on sideloaded APKs
    if (Array.isArray(manifest['uses-permission'])) {
      manifest['uses-permission'] = manifest['uses-permission']
        .filter((perm) => !STRIPPED_PERMISSIONS.has(perm.$?.['android:name']))
        .map((perm) => {
          if (perm.$?.['android:name'] === 'android.permission.WRITE_EXTERNAL_STORAGE') {
            return {
              ...perm,
              $: { ...perm.$, 'android:maxSdkVersion': '29' },
            };
          }
          return perm;
        });
    } else {
      manifest['uses-permission'] = [];
    }

    // Enforce HTTPS via network_security_config.xml and keep extractNativeLibs for bundled yt-dlp/FFmpeg
    const mainApp = manifest.application?.[0];
    if (mainApp && mainApp.$) {
      mainApp.$['android:usesCleartextTraffic'] = 'false';
      mainApp.$['android:networkSecurityConfig'] = '@xml/network_security_config';
      mainApp.$['android:extractNativeLibs'] = 'true';
    }

    return mod;
  });

  config = withAppBuildGradle(config, (mod) => {
    if (mod.modResults.language === 'groovy') mod.modResults.contents = addReleaseSigning(mod.modResults.contents);
    return mod;
  });

  return config;
};

module.exports.addReleaseSigning = addReleaseSigning;
