const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '../node_modules/expo-camera/ios/Current/CameraVideoRecording.swift');
if (!fs.existsSync(file)) process.exit(0);

let source = fs.readFileSync(file, 'utf8');
if (source.includes('my-rental-fleet-bitrate-ready-v7')) process.exit(0);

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

    let device = connection.inputPorts.compactMap { $0.input as? AVCaptureDeviceInput }.first?.device
    if let device {
      var chosen: AVCaptureDevice.Format?
      for format in device.formats {
        let dims = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
        let longSide = max(Int(dims.width), Int(dims.height))
        let shortSide = min(Int(dims.width), Int(dims.height))
        if longSide != 1280 || shortSide != 720 {
          continue
        }
        var supports30 = false
        for range in format.videoSupportedFrameRateRanges {
          if range.maxFrameRate >= 30 && range.minFrameRate <= 30 {
            supports30 = true
          }
        }
        if supports30 {
          chosen = format
          break
        }
      }
      if let chosen {
        do {
          try device.lockForConfiguration()
          device.activeFormat = chosen
          let frame = CMTime(value: 1, timescale: 30)
          device.activeVideoMinFrameDuration = frame
          device.activeVideoMaxFrameDuration = frame
          device.unlockForConfiguration()
        } catch {
          // Leave the camera on its current format if this one cannot be selected.
        }
      }
    }

    var available = videoFileOutput.availableVideoCodecTypes
    var waits = 0
    while available.isEmpty && waits < 20 {
      try? await Task.sleep(nanoseconds: 150_000_000)
      available = videoFileOutput.availableVideoCodecTypes
      waits += 1
    }
    // my-rental-fleet-bitrate-ready-v7
    let codecType = available.contains(.h264) ? AVVideoCodecType.h264 : available.first
    if let codecType {
      var compression: [String: Any] = [
        AVVideoExpectedSourceFrameRateKey: 30,
        AVVideoMaxKeyFrameIntervalKey: 30,
      ]
      if let videoBitrate = delegate?.videoBitrate {
        compression[AVVideoAverageBitRateKey] = videoBitrate
      }
      if codecType == .h264 {
        compression[AVVideoProfileLevelKey] = AVVideoProfileLevelH264HighAutoLevel
      }
      let settings: [String: Any] = [
        AVVideoCodecKey: codecType,
        AVVideoCompressionPropertiesKey: compression,
      ]
      videoFileOutput.setOutputSettings(settings, for: connection)
      self.videoCodecType = codecType
    }
  }

`;

source = source.slice(0, start) + next + source.slice(end);
fs.writeFileSync(file, source);
