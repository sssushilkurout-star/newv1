const { withAndroidManifest, withDangerousMod, AndroidConfig } = require('expo/config-plugins');
const { copyFileSync, mkdirSync, existsSync } = require('fs');
const { resolve } = require('path');

const META_DATA_KEY = 'expo.modules.notifications.large_notification_icon';
const RESOURCE_NAME = 'nearkart_notification_large_icon';
const DENSITIES = ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'];

module.exports = function withNearKartNotificationLargeIcon(config) {
  config = withDangerousMod(config, [
    'android',
    (config) => {
      const root = config.modRequest.projectRoot;
      const source = resolve(root, 'nearkart-icon.png');
      if (!existsSync(source)) {
        throw new Error('NearKart notification logo not found: nearkart-icon.png');
      }

      for (const density of DENSITIES) {
        const folder = resolve(root, `android/app/src/main/res/drawable-${density}`);
        mkdirSync(folder, { recursive: true });
        copyFileSync(source, resolve(folder, `${RESOURCE_NAME}.png`));
      }
      return config;
    },
  ]);

  config = withAndroidManifest(config, (config) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(config.modResults);
    AndroidConfig.Manifest.addMetaDataItemToMainApplication(
      app,
      META_DATA_KEY,
      `@drawable/${RESOURCE_NAME}`,
      'resource'
    );
    return config;
  });

  return config;
};
