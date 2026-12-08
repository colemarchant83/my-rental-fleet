const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '../node_modules/expo-camera/ios/Current/CameraVideoRecording.swift');
if (!fs.existsSync(file)) process.exit(0);

let source = fs.readFileSync(file, 'utf8');
const marker = 'my-rental-fleet-bitrate-ready';
if (source.includes(`${marker}-v2`)) process.exit(0);

const start = 'videoFileOutput.startRecording(to: fileUrl, recordingDelegate: self)';
if (!source.includes('my-rental-fleet-record') && source.includes(start)) {
  source = source.replace(
    start,
    `let audioSession = AVAudioSession.sharedInstance()
    try? audioSession.setCategory(.playAndRecord, mode: .videoRecording, options: [.defaultToSpeaker, .allowBluetooth])
    try? audioSession.setActive(true)
    // my-rental-fleet-record
    videoFileOutput.startRecording(to: fileUrl, recordingDelegate: self)`,
  );
}

const ready = `var available = videoFileOutput.availableVideoCodecTypes
      var waits = 0
      while available.isEmpty && waits < 8 {
        try? await Task.sleep(nanoseconds: 150_000_000)
        available = videoFileOutput.availableVideoCodecTypes
        waits += 1
      }
      // ${marker}-v2
      let codecType = available.contains(.h264) ? AVVideoCodecType.h264 : (available.contains(.hevc) ? AVVideoCodecType.hevc : available.first)
      if let codecType {
        var outputSettings: [String: Any] = [AVVideoCodecKey: codecType]
        if let videoBitrate = delegate?.videoBitrate {
          var compression: [String: Any] = [AVVideoAverageBitRateKey: videoBitrate]
          if codecType == .h264 {
            compression[AVVideoProfileLevelKey] = AVVideoProfileLevelH264HighAutoLevel
          }
          outputSettings[AVVideoCompressionPropertiesKey] = compression
        }
        videoFileOutput.setOutputSettings(outputSettings, for: connection)
        self.videoCodecType = codecType
      }`;

const blocks = [
  `if let codec = options.codec {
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
    }`,
  `if let codec = options.codec {
      let codecType = codec.codecType()
      if videoFileOutput.availableVideoCodecTypes.contains(codecType) {
        var outputSettings: [String: Any] = [AVVideoCodecKey: codecType]
        if let videoBitrate = delegate?.videoBitrate {
          outputSettings[AVVideoCompressionPropertiesKey] = [
            AVVideoAverageBitRateKey: videoBitrate,
            AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
          ]
        }
        videoFileOutput.setOutputSettings(outputSettings, for: connection)
        self.videoCodecType = codecType
      } else if !videoFileOutput.availableVideoCodecTypes.isEmpty {
        throw CameraRecordingException(options.codec?.rawValue)
      }
    }`,
  `if let codec = options.codec {
      let codecType = codec.codecType()
      var available = videoFileOutput.availableVideoCodecTypes
      var waits = 0
      while !available.contains(codecType) && waits < 8 {
        try? await Task.sleep(nanoseconds: 150_000_000)
        available = videoFileOutput.availableVideoCodecTypes
        waits += 1
      }
      // my-rental-fleet-bitrate-ready
      guard available.contains(codecType) else {
        throw CameraRecordingException(options.codec?.rawValue)
      }
      var outputSettings: [String: Any] = [AVVideoCodecKey: codecType]
      if let videoBitrate = delegate?.videoBitrate {
        outputSettings[AVVideoCompressionPropertiesKey] = [
          AVVideoAverageBitRateKey: videoBitrate,
          AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
        ]
      }
      videoFileOutput.setOutputSettings(outputSettings, for: connection)
      self.videoCodecType = codecType
    }`,
];

const matched = blocks.find((block) => source.includes(block));
if (!matched) process.exit(0);
source = source.replace(matched, ready);
fs.writeFileSync(file, source);
