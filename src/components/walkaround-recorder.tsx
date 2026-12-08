import { createElement, memo, useCallback, useEffect, useRef, useState } from 'react';
import { Modal, Platform, StyleSheet, Text, View } from 'react-native';
import { Pressable } from '@/components/pressable';
import { CameraView, useCameraPermissions, useMicrophonePermissions, type VideoCodec } from 'expo-camera';
import * as FileSystem from 'expo-file-system/legacy';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { theme } from '../theme';
import { flattenIfFragmented } from '../fix-video';

const VIDEO_CAP = 99_000_000;
const VIDEO_CAP_NOTE = 'Recording stops automatically at 100 MB.';

type Props = {
  visible: boolean;
  onClose: () => void;
  onRecorded: (uri: string) => Promise<void>;
};

export function WalkaroundRecorder({ visible, onClose, onRecorded }: Props) {
  if (!visible) return null;
  return Platform.OS === 'web' ? <WebRecorder onClose={onClose} onRecorded={onRecorded} /> : <NativeRecorder onClose={onClose} onRecorded={onRecorded} />;
}

function useStayAwake() {
  useEffect(() => {
    void activateKeepAwakeAsync('walkaround');
    return () => deactivateKeepAwake('walkaround');
  }, []);
}

function WebRecorder({ onClose, onRecorded }: Omit<Props, 'visible'>) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const session = useRef<WebSession | null>(null);
  const [ready, setReady] = useState(false);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useStayAwake();

  useEffect(() => {
    let live = true;
    const open = async () => {
      try {
        const pending = primedCamera;
        primedCamera = null;
        let opened: WebSession;
        try {
          opened = await (pending ?? openWebCamera());
        } catch (error) {
          if (!pending) throw error;
          opened = await openWebCamera();
        }
        if (!live) {
          opened.stop();
          return;
        }
        session.current = opened;
        const video = videoRef.current;
        if (!video) throw new Error('camera');
        video.muted = true;
        video.playsInline = true;
        video.srcObject = opened.preview;
        await video.play();
        if (live) {
          setError('');
          setReady(true);
        }
      } catch (error) {
        session.current?.stop();
        session.current = null;
        if (live) {
          setReady(false);
          setError(cameraStartMessage(error));
        }
      }
    };
    void open();
    return () => {
      live = false;
      session.current?.stop();
      session.current = null;
    };
  }, [attempt]);

  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [recording]);

  const start = () => {
    if (!session.current || recording) return;
    setError('');
    setSeconds(0);
    setRecording(true);
    void session.current.start(
      () => {
        setRecording(false);
        setSaving(false);
        setError('The camera stopped while the signal was changing. This video was not saved. Record it again.');
      },
      () => {
        void finish();
      },
    ).catch((error) => {
      setRecording(false);
      setError(recordFailure(error));
    });
  };

  const finish = async () => {
    if (!session.current || saving) return;
    setSaving(true);
    setRecording(false);
    let url = '';
    try {
      url = await session.current.finish();
      session.current.stop();
      await onRecorded(url);
    } catch (error) {
      setSaving(false);
      setError(error instanceof Error && error.message.startsWith('This video') ? error.message : 'This video could not be saved on the device. Try again.');
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  };

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        <View style={styles.preview}>
          {createElement('video', {
            ref: videoRef,
            autoPlay: true,
            playsInline: true,
            muted: true,
            style: { width: '100%', height: '100%', objectFit: 'cover', backgroundColor: '#000' },
          })}
        </View>
        {saving ? (
          <View style={styles.saving}>
            <Text style={styles.savingTitle}>Saving the video</Text>
            <Text style={styles.savingNote}>A long video can take a minute. Keep this screen open.</Text>
          </View>
        ) : null}
        {saving ? null : (
          <View style={styles.controls}>
            {!saving && recording ? <Text style={styles.timer}>{formatClock(seconds)}</Text> : null}
            {!saving ? <Text style={styles.note}>{VIDEO_CAP_NOTE}</Text> : null}
            {!saving && error ? <Text style={styles.error}>{error}</Text> : null}
            {recording ? (
              <Pressable style={styles.stop} onPress={() => void finish()}>
                <Text style={styles.stopText}>Stop</Text>
              </Pressable>
            ) : (
              <Pressable
                style={[styles.record, !ready && !error && styles.dim]}
                onPress={error ? () => setAttempt((value) => value + 1) : start}
                disabled={!ready && !error}
              >
                <Text style={styles.recordText}>{error ? 'Try again' : 'Record'}</Text>
              </Pressable>
            )}
            {!recording ? (
              <Pressable onPress={onClose}>
                <Text style={styles.cancel}>Cancel</Text>
              </Pressable>
            ) : null}
          </View>
        )}
      </View>
    </Modal>
  );
}

type WebSession = {
  preview: MediaStream;
  start: (onInterrupted: (message: string) => void, onSizeLimit: () => void) => Promise<void>;
  finish: () => Promise<string>;
  stop: () => void;
};

let primedCamera: Promise<WebSession> | null = null;

export function primeWalkaroundCamera() {
  if (Platform.OS !== 'web' || typeof navigator === 'undefined' || !navigator.mediaDevices) return;
  if (!primedCamera) {
    primedCamera = openWebCamera().catch((error) => {
      primedCamera = null;
      throw error;
    });
  }
}

async function openWebCamera(): Promise<WebSession> {
  const stream = await claimCamera();
  const track = stream.getVideoTracks()[0];
  const settings = track?.getSettings() ?? {};
  const longSide = Math.max(settings.width || 0, settings.height || 0);
  const capped = longSide > 1920 ? capAt1080(stream) : directCapture(stream);
  let recorder: MediaRecorder | null = null;
  let chunks: Blob[] = [];
  let stopping = false;
  let interrupted = false;
  let watch = 0;

  let sizeWatch = 0;

  const stop = () => {
    window.clearInterval(watch);
    window.clearInterval(sizeWatch);
    capped.stop();
    if (recorder && recorder.state === 'recording') recorder.stop();
    stream.getTracks().forEach((item) => item.stop());
  };

  return {
    preview: stream,
    start: async (onInterrupted, onSizeLimit) => {
      chunks = [];
      stopping = false;
      interrupted = false;
      window.clearInterval(watch);
      window.clearInterval(sizeWatch);
      const output = await capped.ready;
      const mime = [
        'video/mp4;codecs=avc1',
        'video/mp4',
        'video/webm;codecs=h264',
        'video/webm;codecs=vp8',
        'video/webm',
      ].find((type) => MediaRecorder.isTypeSupported(type));
      const options: MediaRecorderOptions = { videoBitsPerSecond: 4_000_000 };
      if (mime) options.mimeType = mime;
      recorder = new MediaRecorder(output, options);
      let bytes = 0;
      let hitLimit = false;
      recorder.ondataavailable = (event) => {
        if (event.data.size) {
          chunks.push(event.data);
          bytes += event.data.size;
        }
        if (!hitLimit && !stopping && !interrupted && bytes >= VIDEO_CAP) {
          hitLimit = true;
          window.clearInterval(sizeWatch);
          onSizeLimit();
        }
      };
      const cutOff = () => {
        if (stopping || interrupted) return;
        interrupted = true;
        stopping = true;
        window.clearInterval(watch);
        window.clearInterval(sizeWatch);
        onInterrupted('The camera stopped while the signal was changing. This video was not saved. Record it again.');
        if (recorder && recorder.state === 'recording') recorder.stop();
      };
      recorder.onerror = () => cutOff();
      output.getVideoTracks().forEach((track) => {
        track.addEventListener('ended', () => {
          if (!stopping) cutOff();
        });
      });
      watch = window.setInterval(() => {
        if (capped.stalled()) cutOff();
      }, 1000);
      sizeWatch = window.setInterval(() => {
        if (recorder && recorder.state === 'recording') {
          try {
            recorder.requestData();
          } catch {
            // The browser reports the size on its own when recording stops.
          }
        }
      }, 1000);
      // One finished file when they press stop. A one-second slice leaves a file with no ending, which the iPhone plays as a live broadcast.
      recorder.start();
    },
    finish: () =>
      new Promise((resolve, reject) => {
        if (!recorder || recorder.state === 'inactive') {
          reject(new Error('not recording'));
          return;
        }
        stopping = true;
        window.clearInterval(watch);
        window.clearInterval(sizeWatch);
        recorder.onstop = () => {
          const raw = new Blob(chunks, { type: recorder?.mimeType || 'video/mp4' });
          if (interrupted || !raw.size) {
            reject(new Error('This video was cut off before it finished saving. It was not kept. Record it again.'));
            return;
          }
          void flattenIfFragmented(raw).catch(() => raw).then(async (blob) => {
            const ok = await recordedVideoPlays(blob).catch(() => false);
            if (!ok && blob.size < 1000) {
              reject(new Error('This video was cut off before it finished saving. It was not kept. Record it again.'));
              return;
            }
            resolve(URL.createObjectURL(blob));
          }).catch(() => {
            reject(new Error('This video could not be saved on the device. Try again.'));
          });
        };
        recorder.stop();
      }),
    stop,
  };
}

function directCapture(source: MediaStream) {
  let lastLive = Date.now();
  const track = source.getVideoTracks()[0];
  const watch = window.setInterval(() => {
    if (track && track.readyState === 'live' && !track.muted) lastLive = Date.now();
  }, 500);
  return {
    ready: Promise.resolve(source),
    stalled: () => Date.now() - lastLive > 3000,
    stop: () => window.clearInterval(watch),
  };
}

function cameraStartMessage(error: unknown) {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'The camera could not start. Allow camera access and try again.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return 'The camera is in use by something else. Close other camera apps and tap Try again.';
  }
  return 'The camera could not start. Tap Try again.';
}

async function claimCamera() {
  const videos: MediaTrackConstraints[] = [
    { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    { facingMode: { ideal: 'environment' } },
    {},
  ];
  let last: unknown;
  for (const video of videos) {
    for (const audio of [true, false]) {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio, video });
      } catch (error) {
        last = error;
        const name = error instanceof DOMException ? error.name : '';
        if ((name === 'NotAllowedError' || name === 'PermissionDeniedError') && !audio) throw error;
      }
    }
  }
  throw last instanceof Error ? last : new Error('camera');
}

function fittedSize(width: number, height: number) {
  const scale = Math.min(1, 1920 / Math.max(width, height));
  return {
    width: Math.max(2, Math.round((width * scale) / 2) * 2),
    height: Math.max(2, Math.round((height * scale) / 2) * 2),
  };
}

function capAt1080(source: MediaStream) {
  const video = document.createElement('video');
  video.srcObject = source;
  video.muted = true;
  video.playsInline = true;
  void video.play().catch(() => undefined);
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  let drawing = true;
  let captured: MediaStream | null = null;
  let seenFrame = false;
  let lastTime = -1;
  let lastMove = Date.now();
  const ready = new Promise<MediaStream>((resolve) => {
    const wait = () => {
      if (!drawing) return;
      const width = video.videoWidth;
      const height = video.videoHeight;
      if (!width || !height) {
        requestAnimationFrame(wait);
        return;
      }
      const size = fittedSize(width, height);
      canvas.width = size.width;
      canvas.height = size.height;
      captured = typeof canvas.captureStream === 'function' ? canvas.captureStream(30) : null;
      if (!captured) {
        drawing = false;
        resolve(source);
        return;
      }
      const audio = source.getAudioTracks()[0];
      if (audio) captured.addTrack(audio);
      const draw = () => {
        if (!drawing || !context) return;
        if (video.currentTime !== lastTime) {
          seenFrame = true;
          lastTime = video.currentTime;
          lastMove = Date.now();
        }
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        requestAnimationFrame(draw);
      };
      draw();
      resolve(captured);
    };
    requestAnimationFrame(wait);
  });
  return {
    ready,
    stalled: () => seenFrame && Date.now() - lastMove > 3000,
    stop: () => {
      drawing = false;
      captured?.getTracks().forEach((item) => item.stop());
    },
  };
}

function recordedVideoPlays(blob: Blob) {
  return new Promise<boolean>((resolve) => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      video.removeAttribute('src');
      video.load();
      resolve(ok);
    };
    const timer = window.setTimeout(() => finish(false), 15000);
    const accept = () => {
      window.clearTimeout(timer);
      const visible = video.videoWidth > 0;
      const timed = Number.isFinite(video.duration) && video.duration >= 0.4;
      finish(visible && (timed || video.duration === Infinity));
    };
    video.onloadedmetadata = () => {
      if (video.videoWidth > 0 && Number.isFinite(video.duration) && video.duration >= 0.4) {
        accept();
        return;
      }
      video.addEventListener('timeupdate', () => accept(), { once: true });
      try {
        video.currentTime = 1e101;
      } catch {
        accept();
      }
      window.setTimeout(accept, 1500);
    };
    video.onerror = () => {
      window.clearTimeout(timer);
      finish(false);
    };
    video.src = url;
  });
}

function NativeRecorder({ onClose, onRecorded }: Omit<Props, 'visible'>) {
  const camera = useRef<CameraView>(null);
  const [cameraPermission, requestCamera] = useCameraPermissions();
  const [micPermission, requestMic] = useMicrophonePermissions();
  const [opened, setOpened] = useState(false);
  const [ready, setReady] = useState(false);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const stopping = useRef(false);
  const priming = useRef(false);
  const tooFast = useRef(false);
  const secondsRef = useRef(0);
  const markOpened = useCallback(() => setOpened(true), []);
  const onProgress = useCallback((event: { duration: number; fileSize: number }) => {
    if (priming.current || tooFast.current || Platform.OS !== 'ios') return;
    if (event.duration >= 3 && event.fileSize / event.duration > 1_200_000) {
      tooFast.current = true;
      try {
        camera.current?.stopRecording();
      } catch {
        // The recording already stopped.
      }
    }
  }, []);
  useStayAwake();

  useEffect(() => {
    if (cameraPermission && !cameraPermission.granted) void requestCamera();
    if (micPermission && !micPermission.granted) void requestMic();
  }, [cameraPermission, micPermission, requestCamera, requestMic]);

  useEffect(() => {
    if (!opened) return;
    if (Platform.OS !== 'ios') {
      setReady(true);
      return;
    }
    let live = true;
    const prime = async () => {
      const cameraView = camera.current;
      if (!cameraView) {
        if (live) setReady(true);
        return;
      }
      priming.current = true;
      for (let attempt = 0; attempt < 3 && live; attempt += 1) {
        const started = Date.now();
        const pending = recordAtLowRate(cameraView, 8_000_000);
        await new Promise((resolve) => setTimeout(resolve, 1200));
        if (!live) {
          try {
            cameraView.stopRecording();
          } catch {
            // The camera was already closed.
          }
          await pending?.catch(() => undefined);
          priming.current = false;
          return;
        }
        try {
          cameraView.stopRecording();
        } catch {
          // The setup clip already finished.
        }
        const result = await pending?.catch(() => undefined);
        const size = await fileSize(result?.uri);
        if (result?.uri) await FileSystem.deleteAsync(result.uri, { idempotent: true }).catch(() => undefined);
        const seconds = Math.max(0.4, (Date.now() - started) / 1000);
        if (size > 0 && size / seconds <= 900_000) break;
      }
      priming.current = false;
      if (live) setReady(true);
    };
    void prime();
    return () => {
      live = false;
      try {
        camera.current?.stopRecording();
      } catch {
        // The camera was already closed.
      }
    };
  }, [opened]);

  useEffect(() => {
    if (!recording) return;
    secondsRef.current = 0;
    setSeconds(0);
    const timer = setInterval(() => {
      secondsRef.current += 1;
      setSeconds(secondsRef.current);
    }, 1000);
    return () => clearInterval(timer);
  }, [recording]);

  const stop = () => {
    if (stopping.current || !recording) return;
    stopping.current = true;
    setSaving(true);
    try {
      camera.current?.stopRecording();
    } catch {
      stopping.current = false;
      setSaving(false);
      setRecording(false);
      setError('Recording could not stop. The video was not saved. Try again.');
    }
  };

  const saveRecording = async (result?: { uri: string }) => {
    if (tooFast.current) {
      tooFast.current = false;
      stopping.current = false;
      setSaving(false);
      setRecording(false);
      if (result?.uri) await FileSystem.deleteAsync(result.uri, { idempotent: true }).catch(() => undefined);
      setError('The camera was still too fast, so this one was stopped after a few seconds. Tap Record and start again.');
      return;
    }
    if (!result?.uri) throw new Error('empty');
    setSaving(true);
    try {
      await onRecorded(result.uri);
    } catch {
      stopping.current = false;
      setSaving(false);
      setRecording(false);
      setError('This video could not be saved on the device. Try again.');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
    onClose();
  };

  const start = () => {
    if (!camera.current || recording || !ready) return;
    stopping.current = false;
    tooFast.current = false;
    setError('');
    setSeconds(0);
    setRecording(true);
    void (async () => {
      if (Platform.OS === 'ios' && micPermission && !micPermission.granted) {
        const next = await requestMic();
        if (!next.granted) {
          setRecording(false);
          setError('Turn on the microphone for this app in Settings, then try the video again.');
          return;
        }
      }
      try {
        const result = await recordAtLowRate(camera.current, VIDEO_CAP);
        await saveRecording(result);
      } catch (error) {
        stopping.current = false;
        setRecording(false);
        setSaving(false);
        setError(recordFailure(error));
      }
    })();
  };

  return (
    <Modal visible animationType="none" onRequestClose={onClose}>
      <View style={styles.screen}>
        <StableCamera cameraRef={camera} onReady={markOpened} onProgress={onProgress} />
        <View style={styles.controls}>
          {recording ? <Text style={styles.timer}>{formatClock(seconds)}</Text> : null}
          <Text style={styles.note}>{VIDEO_CAP_NOTE}</Text>
          {error ? <Text style={styles.error}>{error}</Text> : null}
          {recording ? (
            <Pressable style={styles.stop} onPress={stop} disabled={saving}>
              <Text style={styles.stopText}>{saving ? 'Saving...' : 'Stop'}</Text>
            </Pressable>
          ) : (
            <Pressable style={[styles.record, !ready && styles.dim]} onPress={start} disabled={!ready}>
              <Text style={styles.recordText}>{ready ? 'Record' : 'Opening camera...'}</Text>
            </Pressable>
          )}
          {!recording ? (
            <Pressable onPress={onClose}>
              <Text style={styles.cancel}>Cancel</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const StableCamera = memo(function StableCamera({
  cameraRef,
  onReady,
  onProgress,
}: {
  cameraRef: { current: CameraView | null };
  onReady: () => void;
  onProgress: (event: { duration: number; fileSize: number }) => void;
}) {
  return (
    <CameraView
      ref={cameraRef}
      style={styles.preview}
      facing="back"
      mode="video"
      videoQuality={Platform.OS === 'ios' ? '720p' : '1080p'}
      videoBitrate={4_000_000}
      videoStabilizationMode="off"
      onCameraReady={onReady}
      onRecordingProgress={onProgress}
    />
  );
});

async function recordAtLowRate(camera: CameraView, maxFileSize: number) {
  const codecs: (VideoCodec | undefined)[] = Platform.OS === 'ios' ? ['hvc1', 'avc1', undefined] : [undefined];
  let last: unknown;
  for (const codec of codecs) {
    try {
      return await camera.recordAsync(codec ? { maxFileSize, codec } : { maxFileSize });
    } catch (error) {
      last = error;
      if (!recordFailure(error).toLowerCase().includes('codec')) throw error;
    }
  }
  throw last;
}

async function fileSize(uri?: string) {
  if (!uri) return 0;
  const info = await FileSystem.getInfoAsync(uri).catch(() => null);
  return info && info.exists && 'size' in info && typeof info.size === 'number' ? info.size : 0;
}

function recordFailure(error: unknown) {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message.trim()) return error.message.trim();
  return 'Recording could not start. Try again.';
}

function formatClock(total: number) {
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000', justifyContent: 'flex-end' },
  preview: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  note: { color: '#fff', textAlign: 'center', marginHorizontal: 24, marginBottom: 8, fontSize: 15, fontWeight: '700', lineHeight: 20 },
  timer: { color: '#fff', textAlign: 'center', fontSize: 28, fontWeight: '800', marginBottom: 8 },
  error: { color: '#fff', textAlign: 'center', marginHorizontal: 20, marginBottom: 14, fontSize: 18, fontWeight: '700', lineHeight: 24 },
  controls: { position: 'absolute', left: 0, right: 0, bottom: 0, alignItems: 'center', paddingBottom: 36, gap: 16 },
  record: { backgroundColor: theme.danger, borderRadius: 28, paddingVertical: 16, paddingHorizontal: 36 },
  recordText: { color: '#fff', fontWeight: '800', fontSize: 18 },
  dim: { opacity: 0.4 },
  saving: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    backgroundColor: '#000',
  },
  savingTitle: { color: '#fff', fontSize: 28, fontWeight: '800', textAlign: 'center' },
  savingNote: { color: '#e7e1d6', fontSize: 16, textAlign: 'center', marginTop: 12, lineHeight: 22 },
  stop: { backgroundColor: theme.action, borderRadius: 28, paddingVertical: 16, paddingHorizontal: 36 },
  stopText: { color: theme.ink, fontWeight: '800', fontSize: 18 },
  cancel: { color: '#fff', fontWeight: '700', fontSize: 16 },
});
