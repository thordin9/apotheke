// Match the upload fixture's size, solid background and translucent white circle.
const sharp = require('../../v4/node_modules/sharp');
exports.writeImage = async (file, [r, g, b], png) => {
  const image = sharp({ create: { width: 640, height: 480, channels: 3, background: { r,g,b } } })
    .composite([{ input: Buffer.from('<svg width="640" height="480"><circle cx="320" cy="240" r="150" fill="white" opacity="0.528"/></svg>') }]);
  await (png ? image.png() : image.jpeg({ quality: 85 })).toFile(file);
};
