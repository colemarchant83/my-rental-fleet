const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'node_modules/expo-camera/ios/Current/CameraSessionManager.swift');
if (!fs.existsSync(file)) process.exit(0);

let text = fs.readFileSync(file, 'utf8');
if (text.includes('func limitMovieBitrate()')) process.exit(0);

const needle = '      self.updateSessionPreset(preset: delegate.videoQuality.toPreset(), withSessionConfiguration: false)\n    } else {';
const patched = '      self.updateSessionPreset(preset: delegate.videoQuality.toPreset(), withSessionConfiguration: false)\n      self.limitMovieBitrate()\n    } else {';
if (!text.includes(needle)) {
  console.warn('iOS video bitrate patch skipped: camera source changed');
  process.exit(0);
}

const method = `
  // 4 Mbps matches the website. A 1080p walk-around then lasts about 3 minutes and stays under the 100 MB upload limit.
  private func limitMovieBitrate() {
    guard let output = videoFileOutput, let connection = output.connection(with: .video) else {
      return
    }
    guard output.availableVideoCodecTypes.contains(.h264) else {
      return
    }
    output.setOutputSettings(
      [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 4_000_000]
      ],
      for: connection
    )
  }

`;

text = text.replace(needle, patched).replace('  func setupMovieFileCapture(withSessionConfiguration: Bool = true) {', method + '  func setupMovieFileCapture(withSessionConfiguration: Bool = true) {');
fs.writeFileSync(file, text);
