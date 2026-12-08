const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '../node_modules/expo-camera/ios/Current/CameraVideoRecording.swift');
if (!fs.existsSync(file)) process.exit(0);

let source = fs.readFileSync(file, 'utf8');
if (source.includes('my-rental-fleet-bitrate-ready-v5')) process.exit(0);

const oldAudio = `let audioSession = AVAudioSession.sharedInstance()
    try? audioSession.setCategory(.playAndRecord, mode: .videoRecording, options: [.defaultToSpeaker, .allowBluetooth])
    try? audioSession.setActive(true)
    // my-rental-fleet-record`;
const nextAudio = `let audioSession = AVAudioSession.sharedInstance()
    try? audioSession.setCategory(.playAndRecord, mode: .videoRecording, options: [.defaultToSpeaker])
    if (try? audioSession.setActive(true)) == nil {
      try? audioSession.setCategory(.playAndRecord, mode: .videoRecording, options: [])
      try? audioSession.setActive(true)
    }
    // my-rental-fleet-record`;
if (source.includes(oldAudio)) source = source.replace(oldAudio, nextAudio);

const start = 'videoFileOutput.startRecording(to: fileUrl, recordingDelegate: self)';
if (!source.includes('my-rental-fleet-record') && source.includes(start)) {
  source = source.replace(start, `${nextAudio}
    videoFileOutput.startRecording(to: fileUrl, recordingDelegate: self)`);
}

const ready = `if let device = connection.inputPorts.compactMap({ $0.input as? AVCaptureDeviceInput }).first?.device {
        let target = device.formats.first { format in
          let dims = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
          return dims.width == 1280 && dims.height == 720 && format.videoSupportedFrameRateRanges.contains { $0.maxFrameRate >= 30 }
        }
        if let target {
          do {
            try device.lockForConfiguration()
            if device.activeFormat != target {
              device.activeFormat = target
            }
            let frame = CMTime(value: 1, timescale: 30)
            device.activeVideoMinFrameDuration = frame
            device.activeVideoMaxFrameDuration = frame
            device.unlockForConfiguration()
          } catch {
            device.unlockForConfiguration()
          }
        }
      }
      if let session = connection.session, session.sessionPreset != .hd1280x720, session.sessionPreset != .inputPriority, session.canSetSessionPreset(.hd1280x720) {
        session.beginConfiguration()
        session.sessionPreset = .hd1280x720
        session.commitConfiguration()
      }
      var available = videoFileOutput.availableVideoCodecTypes
      var waits = 0
      while available.isEmpty && waits < 20 {
        try? await Task.sleep(nanoseconds: 150_000_000)
        available = videoFileOutput.availableVideoCodecTypes
        waits += 1
      }
      // my-rental-fleet-bitrate-ready-v5
      let codecType = available.contains(.h264) ? AVVideoCodecType.h264 : (available.contains(.hevc) ? AVVideoCodecType.hevc : available.first)
      if let codecType {
        var outputSettings: [String: Any] = [
          AVVideoCodecKey: codecType,
          AVVideoWidthKey: 1280,
          AVVideoHeightKey: 720,
        ]
        if let videoBitrate = delegate?.videoBitrate {
          var compression: [String: Any] = [
            AVVideoAverageBitRateKey: videoBitrate,
            AVVideoExpectedSourceFrameRateKey: 30,
            AVVideoMaxKeyFrameIntervalKey: 30,
          ]
          if codecType == .h264 {
            compression[AVVideoProfileLevelKey] = AVVideoProfileLevelH264HighAutoLevel
          }
          outputSettings[AVVideoCompressionPropertiesKey] = compression
        }
        videoFileOutput.setOutputSettings(outputSettings, for: connection)
        self.videoCodecType = codecType
      }`;

const blocks = [
  `if let session = connection.session, session.sessionPreset != .hd1280x720, session.canSetSessionPreset(.hd1280x720) {
        session.beginConfiguration()
        session.sessionPreset = .hd1280x720
        session.commitConfiguration()
      }
      var available = videoFileOutput.availableVideoCodecTypes
      var waits = 0
      while available.isEmpty && waits < 10 {
        try? await Task.sleep(nanoseconds: 150_000_000)
        available = videoFileOutput.availableVideoCodecTypes
        waits += 1
      }
      // my-rental-fleet-bitrate-ready-v4`,
];

const marker = blocks.find((block) => source.includes(block));
if (marker) {
  const startAt = source.indexOf(marker);
  const endMarker = 'self.videoCodecType = codecType\n      }';
  const endAt = source.indexOf(endMarker, startAt);
  if (endAt === -1) process.exit(0);
  source = source.slice(0, startAt) + ready + source.slice(endAt + endMarker.length);
  fs.writeFileSync(file, source);
  process.exit(0);
}

const original = `if let codec = options.codec {
      let codecType = codec.codecType()
      if videoFileOutput.availableVideoCodecTypes.contains(codecType) {
        var outputSettings: [String: Any] = [AVVideoCodecKey: codecType]
        if let videoBitrate = delegate?.videoBitrate {
          outputSettings[AVVideoCompressionPropertiesKey] = [AVVideoAverageBitRateKey: videoBitrate]
        }
        videoFileOutput.setOutputSettings(outputSettings, for: connection)
        self.videoCodecType = codecType
      } else {
        throw CameraRecordingException(options.codec?.rawValue)
      }
    }`;
if (!source.includes(original)) process.exit(0);
source = source.replace(original, ready);
fs.writeFileSync(file, source);
