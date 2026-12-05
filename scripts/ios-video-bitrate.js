const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'node_modules/expo-camera/ios/Current');
const sessionFile = path.join(root, 'CameraSessionManager.swift');
const viewFile = path.join(root, 'CameraView.swift');
if (!fs.existsSync(sessionFile) || !fs.existsSync(viewFile)) process.exit(0);

let session = fs.readFileSync(sessionFile, 'utf8');
if (!session.includes('AVOutputSettingsAssistant')) {
  session = session.replace(/\n  \/\/ Applied while the camera is stopped\.[\s\S]*?\n  func setupMovieFileCapture/, '\n  func setupMovieFileCapture');
  session = session.replace(/\n  \/\/ Applied after the camera is running\.[\s\S]*?\n  func setupMovieFileCapture/, '\n  func setupMovieFileCapture');
  session = session.replace(/\n  \/\/ 4 Mbps matches the website\.[\s\S]*?\n  func setupMovieFileCapture/, '\n  func setupMovieFileCapture');
  session = session.replace(/\n  \/\/ The connection does not exist until the camera has started once\.[\s\S]*?\n  func setupMovieFileCapture/, '\n  func setupMovieFileCapture');
  const method = `
  // The connection does not exist until the camera has started once. Stop it, apply 4 Mbps, then start it again.
  @discardableResult
  func limitMovieBitrate() -> Bool {
    guard let output = videoFileOutput, let connection = output.connection(with: .video) else {
      return false
    }
    guard let assistant = AVOutputSettingsAssistant(preset: .preset1920x1080),
          var settings = assistant.videoSettings else {
      return false
    }
    var compression = settings[AVVideoCompressionPropertiesKey] as? [String: Any] ?? [:]
    compression[AVVideoAverageBitRateKey] = 4_000_000
    compression[AVVideoExpectedSourceFrameRateKey] = 30
    compression[AVVideoMaxKeyFrameIntervalKey] = 30
    settings[AVVideoCompressionPropertiesKey] = compression
    output.setOutputSettings(settings, for: connection)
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
      if delegate.mode == .video, self.session.isRunning {
        self.session.stopRunning()
        _ = self.limitMovieBitrate()
        if !self.session.isRunning {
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
      .replace(
        '  func setupMovieFileCapture(withSessionConfiguration: Bool = true) {',
        method + '  func setupMovieFileCapture(withSessionConfiguration: Bool = true) {'
      );
    fs.writeFileSync(sessionFile, session);
  }
}

let view = fs.readFileSync(viewFile, 'utf8');
if (!view.includes('usleep(200_000)')) {
  view = view.replace(
    `      if self.session.isRunning {
        self.session.stopRunning()
      }
      _ = self.sessionManager.limitMovieBitrate()
      self.sessionManager.updateCameraIsActive()
`,
    ''
  );
  const needle = '      self.sessionManager.updateCameraIsActive()\n      DispatchQueue.main.async {';
  const patched = `      self.sessionManager.updateCameraIsActive()
      if self.session.isRunning {
        self.session.stopRunning()
      }
      if !self.sessionManager.limitMovieBitrate() {
        self.sessionManager.updateCameraIsActive()
        usleep(200_000)
        if self.session.isRunning {
          self.session.stopRunning()
        }
        _ = self.sessionManager.limitMovieBitrate()
      }
      self.sessionManager.updateCameraIsActive()
      DispatchQueue.main.async {`;
  if (!view.includes(needle)) {
    console.warn('iOS video bitrate patch skipped: camera view changed');
  } else {
    fs.writeFileSync(viewFile, view.replace(needle, patched));
  }
}
