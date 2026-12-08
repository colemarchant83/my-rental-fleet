const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '../node_modules/expo-camera/ios/Current/CameraVideoRecording.swift');
if (!fs.existsSync(file)) process.exit(0);

let source = fs.readFileSync(file, 'utf8');
if (source.includes('my-rental-fleet-bitrate-ready-v6')) process.exit(0);

const lateAudio = `let audioSession = AVAudioSession.sharedInstance()
    try? audioSession.setCategory(.playAndRecord, mode: .videoRecording, options: [.defaultToSpeaker])
    if (try? audioSession.setActive(true)) == nil {
      try? audioSession.setCategory(.playAndRecord, mode: .videoRecording, options: [])
      try? audioSession.setActive(true)
    }
    // my-rental-fleet-record
    videoFileOutput.startRecording(to: fileUrl, recordingDelegate: self)`;
if (source.includes(lateAudio)) {
  source = source.replace(lateAudio, 'videoFileOutput.startRecording(to: fileUrl, recordingDelegate: self)');
}

const start = source.indexOf('  private func setVideoOptions(');
const end = source.indexOf('  func fileOutput(', start);
if (start === -1 || end === -1) process.exit(0);

const next = `  private func setVideoOptions(
    options: CameraRecordingOptions,
    for connection: AVCaptureConnection,
    videoFileOutput: AVCaptureMovieFileOutput
  ) async throws {
    let audioSession = AVAudioSession.sharedInstance()
    try? audioSession.setCategory(.playAndRecord, mode: .videoRecording, options: [.defaultToSpeaker])
    if (try? audioSession.setActive(true)) == nil {
      try? audioSession.setCategory(.playAndRecord, mode: .default, options: [])
      try? audioSession.setActive(true)
    }

    if let maxDuration = options.maxDuration {
      videoFileOutput.maxRecordedDuration = CMTime(seconds: maxDuration, preferredTimescale: 1000)
    }
    if let maxFileSize = options.maxFileSize {
      videoFileOutput.maxRecordedFileSize = Int64(maxFileSize)
    }
    if connection.isVideoStabilizationSupported {
      connection.preferredVideoStabilizationMode = .off
    }

    if let session = connection.session {
      session.beginConfiguration()
      if #available(iOS 16.0, *) {
        if let photo = session.outputs.compactMap({ $0 as? AVCapturePhotoOutput }).first,
          let smallest = photo.supportedMaxPhotoDimensions.min(by: { Int($0.width) * Int($0.height) < Int($1.width) * Int($1.height) }) {
          photo.maxPhotoDimensions = smallest
        }
      }
      if session.canSetSessionPreset(.hd1280x720) {
        session.sessionPreset = .hd1280x720
      } else if session.canSetSessionPreset(.vga640x480) {
        session.sessionPreset = .vga640x480
      }
      session.commitConfiguration()
    }

    if let device = videoFileOutput.connection(with: .video)?.inputPorts.compactMap({ $0.input as? AVCaptureDeviceInput }).first?.device {
      let target = device.formats.first { format in
        let dims = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
        let longSide = max(Int(dims.width), Int(dims.height))
        let shortSide = min(Int(dims.width), Int(dims.height))
        return longSide == 1280 && shortSide == 720 && format.videoSupportedFrameRateRanges.contains { $0.maxFrameRate >= 30 && $0.minFrameRate <= 30 }
      }
      if let target {
        do {
          try device.lockForConfiguration()
          device.activeFormat = target
          let frame = CMTime(value: 1, timescale: 30)
          device.activeVideoMinFrameDuration = frame
          device.activeVideoMaxFrameDuration = frame
          device.unlockForConfiguration()
        } catch {
          // The 720p preset stays in place when this format cannot be selected.
        }
      }
    }

    guard let outputConnection = videoFileOutput.connection(with: .video) else { return }
    if outputConnection.isVideoStabilizationSupported {
      outputConnection.preferredVideoStabilizationMode = .off
    }
    var available = videoFileOutput.availableVideoCodecTypes
    var waits = 0
    while available.isEmpty && waits < 20 {
      try? await Task.sleep(nanoseconds: 150_000_000)
      available = videoFileOutput.availableVideoCodecTypes
      waits += 1
    }
    // my-rental-fleet-bitrate-ready-v6
    let codecType = available.contains(.h264) ? AVVideoCodecType.h264 : available.first
    guard let codecType else { return }
    var compression: [String: Any] = [
      AVVideoExpectedSourceFrameRateKey: 30,
      AVVideoMaxKeyFrameIntervalKey: 30,
    ]
    if let videoBitrate = delegate?.videoBitrate {
      compression[AVVideoAverageBitRateKey] = videoBitrate
    }
    if codecType == .h264 {
      compression[AVVideoProfileLevelKey] = AVVideoProfileLevelH264HighAutoLevel
    } else {
      compression[AVVideoQualityKey] = 0.35
    }
    videoFileOutput.setOutputSettings([
      AVVideoCodecKey: codecType,
      AVVideoCompressionPropertiesKey: compression,
    ], for: outputConnection)
    self.videoCodecType = codecType
  }

`;

source = source.slice(0, start) + next + source.slice(end);
fs.writeFileSync(file, source);
