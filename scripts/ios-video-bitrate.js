const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'node_modules/expo-camera/ios/Current');
const sessionFile = path.join(root, 'CameraSessionManager.swift');
const viewFile = path.join(root, 'CameraView.swift');
if (!fs.existsSync(sessionFile) || !fs.existsSync(viewFile)) process.exit(0);

let session = fs.readFileSync(sessionFile, 'utf8');
if (!session.includes('AVVideoExpectedSourceFrameRateKey')) {
  session = session.replace('      self.limitMovieBitrate()\n', '');
  session = session.replace(/\n  \/\/ Applied after the camera is running\.[\s\S]*?\n  func setupMovieFileCapture/, '\n  func setupMovieFileCapture');
  session = session.replace(/\n  \/\/ 4 Mbps matches the website\.[\s\S]*?\n  func setupMovieFileCapture/, '\n  func setupMovieFileCapture');
  const method = `
  // Applied after the camera is running. 2.5 Mbps leaves room for the encoder to run a little hot and still stay near 3 minutes under 100 MB.
  @discardableResult
  func limitMovieBitrate() -> Bool {
    guard let output = videoFileOutput, let connection = output.connection(with: .video) else {
      return false
    }
    guard output.availableVideoCodecTypes.contains(.h264) else {
      return false
    }
    output.setOutputSettings(
      [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoCompressionPropertiesKey: [
          AVVideoAverageBitRateKey: 2_500_000,
          AVVideoExpectedSourceFrameRateKey: 30,
          AVVideoMaxKeyFrameIntervalKey: 30,
          AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel
        ]
      ],
      for: connection
    )
    return true
  }

`;
  if (!session.includes('func setupMovieFileCapture(withSessionConfiguration: Bool = true) {')) {
    console.warn('iOS video bitrate patch skipped: camera source changed');
  } else {
    session = session.replace(
      '  func setupMovieFileCapture(withSessionConfiguration: Bool = true) {',
      method + '  func setupMovieFileCapture(withSessionConfiguration: Bool = true) {'
    );
    fs.writeFileSync(sessionFile, session);
  }
}

let view = fs.readFileSync(viewFile, 'utf8');
if (!view.includes('limitMovieBitrate()')) {
  const needle = '      self.sessionManager.updateCameraIsActive()\n      DispatchQueue.main.async {';
  const patched = `      self.sessionManager.updateCameraIsActive()
      if !self.sessionManager.limitMovieBitrate() {
        usleep(200_000)
        _ = self.sessionManager.limitMovieBitrate()
      }
      DispatchQueue.main.async {`;
  if (!view.includes(needle)) {
    console.warn('iOS video bitrate patch skipped: camera view changed');
  } else {
    fs.writeFileSync(viewFile, view.replace(needle, patched));
  }
}
