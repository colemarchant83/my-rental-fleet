const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '../node_modules/expo-camera/android/src/main/java/expo/modules/camera/ExpoCameraView.kt');
if (!fs.existsSync(file)) process.exit(0);

let text = fs.readFileSync(file, 'utf8');
if (text.includes('val recording = activeRecording')) process.exit(0);

const stop = `  fun stopRecording() {
    isRecording = false
    activeRecording?.close()
  }`;
const safeStop = `  fun stopRecording() {
    isRecording = false
    val recording = activeRecording
    activeRecording = null
    try {
      recording?.close()
    } catch (_: Exception) {
    }
  }`;
if (!text.includes(stop)) process.exit(0);
text = text.replace(stop, safeStop);

const cleanup = `  fun cleanupCamera() {
    orientationEventListener.disable()
    cancelCoroutineScope()
    cameraProvider?.unbindAll()`;
const safeCleanup = `  fun cleanupCamera() {
    orientationEventListener.disable()
    val recording = activeRecording
    activeRecording = null
    try {
      recording?.close()
    } catch (_: Exception) {
    }
    cancelCoroutineScope()
    try {
      cameraProvider?.unbindAll()
    } catch (_: Exception) {
    }`;
if (!text.includes(cleanup)) {
  fs.writeFileSync(file, text);
  process.exit(0);
}
text = text.replace(cleanup, safeCleanup);
fs.writeFileSync(file, text);
