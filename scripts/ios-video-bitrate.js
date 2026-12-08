const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '../node_modules/expo-camera/ios/Current/CameraVideoRecording.swift');
if (!fs.existsSync(file)) process.exit(0);

let source = fs.readFileSync(file, 'utf8');
if (source.includes('my-rental-fleet-record')) process.exit(0);

const start = 'videoFileOutput.startRecording(to: fileUrl, recordingDelegate: self)';
if (!source.includes(start)) process.exit(0);

source = source.replace(
  start,
  `let audioSession = AVAudioSession.sharedInstance()
    try? audioSession.setCategory(.playAndRecord, mode: .videoRecording, options: [.defaultToSpeaker, .allowBluetooth])
    try? audioSession.setActive(true)
    // my-rental-fleet-record
    videoFileOutput.startRecording(to: fileUrl, recordingDelegate: self)`,
);

source = source.replace(
  `if let videoBitrate = delegate?.videoBitrate {
          outputSettings[AVVideoCompressionPropertiesKey] = [AVVideoAverageBitRateKey: videoBitrate]
        }`,
  `if let videoBitrate = delegate?.videoBitrate {
          outputSettings[AVVideoCompressionPropertiesKey] = [
            AVVideoAverageBitRateKey: videoBitrate,
            AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
          ]
        }`,
);

source = source.replace(
  `} else {
        throw CameraRecordingException(options.codec?.rawValue)
      }`,
  `} else if !videoFileOutput.availableVideoCodecTypes.isEmpty {
        throw CameraRecordingException(options.codec?.rawValue)
      }`,
);

fs.writeFileSync(file, source);
