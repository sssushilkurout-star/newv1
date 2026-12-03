const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

async function main() {
  const root = path.resolve(__dirname, '..');
  const source = path.join(root, 'file_00000000aa148210bc80919239a2cfda.png');
  const outputDir = path.join(root, 'assets');
  const output = path.join(outputDir, 'nearkart-adaptive.png');

  if (!fs.existsSync(source)) {
    throw new Error('NearKart app icon source is missing: ' + source);
  }

  fs.mkdirSync(outputDir, { recursive: true });

  // Keep the artwork inside Android's adaptive-icon safe zone so the
  // system circle/squircle mask does not cut off the logo.
  const artwork = await sharp(source)
    .resize(640, 640, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

  await sharp({
    create: {
      width: 1024,
      height: 1024,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: artwork, gravity: 'centre' }])
    .png()
    .toFile(output);

  const soundSource = path.join(root, 'ElevenLabs_audio_elevenlabs-sound-effects-v3_Soft gentle not_2026-12-03T04_30_59.mp3');
  const soundOutput = path.join(outputDir, 'nearkart_notification.mp3');
  if (!fs.existsSync(soundSource)) {
    throw new Error('NearKart notification sound source is missing: ' + soundSource);
  }
  fs.copyFileSync(soundSource, soundOutput);
  console.log('Created padded Android adaptive icon:', output);
  console.log('Prepared NearKart notification sound:', soundOutput);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
