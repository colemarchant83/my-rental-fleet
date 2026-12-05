const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'node_modules/expo-camera/ios/Current');
const sessionFile = path.join(root, 'CameraSessionManager.swift');
const viewFile = path.join(root, 'CameraView.swift');
if (!fs.existsSync(sessionFile) || !fs.existsSync(viewFile)) process.exit(0);

let session = fs.readFileSync(sessionFile, 'utf8');
if (!session.includes('AVVideoAverageBitRateKey: 4_000_000')) {
  session = session.replace(/\n  \/\/ Applied after the camera is running\.[\s\S]*?\n  func setupMovieFileCapture/, '\n  func setupMovieFileCapture');
  session = session.replace(/\n  \/\/ 4 Mbps matches the website\.[\s\S]*?\n  func setupMovieFileCapture/, '\n  func setupMovieFileCapture');
  session = session.replace(/\n  \/\/ Applied while the camera is stopped\.[\s\S]*?\n  func setupMovieFileCapture/, '\n  func setupMovieFileCapture');
  const method = `
  // Applied while the camera is stopped. 4 Mbps matches the website, so a 1080p walk-around lasts about 3 minutes under 100 MB.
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
          AVVideoAverageBitRateKey: 4_000_000,
          AVVideoExpectedSourceFrameRateKey: 30,
          AVVideoMaxKeyFrameIntervalKey: 30
        ]
      ],
      for: connection
    )
    return true
  }

`;
  const guardNeedle = `  func setCameraMode() {
    guard let delegate else {
      return
    }
    self.session.beginConfiguration()`;
  const guardPatched = `  func setCameraMode() {
    guard let delegate else {
      return
    }
    defer {
      if delegate.mode == .video {
        let wasRunning = self.session.isRunning
        if wasRunning {
          self.session.stopRunning()
        }
        _ = self.limitMovieBitrate()
        if wasRunning {
          self.session.startRunning()
        }
      }
    }
    self.session.beginConfiguration()`;
  if (!session.includes('func setupMovieFileCapture(withSessionConfiguration: Bool = true) {') || !session.includes(guardNeedle)) {
    console.warn('iOS video bitrate patch skipped: camera source changed');
  } else {
    session = session
      .replace(guardNeedle, guardPatched)
      .replace('  func setupMovieFileCapture(withSessionConfiguration: Bool = true) {', method + '  func setupMovieFileCapture(withSessionConfiguration: Bool = true) {');
    fs.writeFileSync(sessionFile, session);
  }
}

let view = fs.readFileSync(viewFile, 'utf8');
const already = view.includes('session.stopRunning()') && view.includes('limitMovieBitrate()');
if (!already) {
  view = view.replace(
    `      if !self.sessionManager.limitMovieBitrate() {
        usleep(200_000)
        _ = self.sessionManager.limitMovieBitrate()
      }
      self.sessionManager.updateCameraIsActive()`,
    ''
  );
  const needle = '      self.sessionManager.updateCameraIsActive()\n      DispatchQueue.main.async {';
  const patched = `      if self.session.isRunning {
        self.session.stopRunning()
      }
      _ = self.sessionManager.limitMovieBitrate()
      self.sessionManager.updateCameraIsActive()
      DispatchQueue.main.async {`;
  if (!view.includes(needle) && !view.includes('limitMovieBitrate()')) {
    console.warn('iOS video bitrate patch skipped: camera view changed');
  } else if (view.includes(needle)) {
    fs.writeFileSync(viewFile, view.replace(needle, patched));
  }
}
