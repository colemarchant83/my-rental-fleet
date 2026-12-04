import { createElement, useEffect, useState } from 'react';
import { Modal, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { Image } from 'expo-image';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useDisplayUri } from '../media';
import { theme } from '../theme';

function clampPan(x: number, y: number, scale: number, width: number, height: number) {
  'worklet';
  const maxX = Math.max(0, (width * (scale - 1)) / 2);
  const maxY = Math.max(0, (height * (scale - 1)) / 2);
  return {
    x: Math.min(maxX, Math.max(-maxX, x)),
    y: Math.min(maxY, Math.max(-maxY, y)),
  };
}

export function ZoomModal({ uri, onClose }: { uri: string | null; onClose: () => void }) {
  const [zoomed, setZoomed] = useState(false);
  const { width, height } = useWindowDimensions();
  const desktop = Platform.OS === 'web' && width >= 900;
  const display = useDisplayUri(uri && !uri.startsWith('http') ? uri : undefined, uri?.startsWith('http') ? uri : undefined);
  const shown = !uri ? '' : Platform.OS === 'web' ? uri : display.uri || (!uri.startsWith('http') ? uri : '');
  useEffect(() => {
    setZoomed(false);
  }, [uri]);
  if (!uri) return null;

  return (
    <Modal visible animationType="fade" onRequestClose={onClose} transparent>
      <GestureHandlerRootView style={styles.backdrop}>
        {Platform.OS === 'web' ? (
          <WebZoom uri={shown} zoomed={zoomed} desktop={desktop} onToggle={() => setZoomed((value) => !value)} />
        ) : shown ? (
          <PhoneZoom uri={shown} width={width} height={Math.max(280, height - 160)} />
        ) : (
          <Text style={styles.hint}>Loading photo</Text>
        )}
        <Text style={styles.hint}>{desktop ? (zoomed ? 'Click the photo to shrink it' : 'Click the photo to zoom') : Platform.OS === 'web' ? 'Double-tap the photo to zoom' : 'Pinch or double-tap to zoom'}</Text>
        <Pressable style={styles.close} onPress={onClose}>
          <Text style={styles.closeText}>Close</Text>
        </Pressable>
      </GestureHandlerRootView>
    </Modal>
  );
}

function PhoneZoom({ uri, width, height }: { uri: string; width: number; height: number }) {
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const panX = useSharedValue(0);
  const panY = useSharedValue(0);
  const savedX = useSharedValue(0);
  const savedY = useSharedValue(0);
  const reset = () => {
    'worklet';
    scale.value = withTiming(1, { duration: 160 });
    savedScale.value = 1;
    panX.value = withTiming(0, { duration: 160 });
    panY.value = withTiming(0, { duration: 160 });
    savedX.value = 0;
    savedY.value = 0;
  };
  const pinch = Gesture.Pinch()
    .onBegin(() => {
      savedScale.value = scale.value;
      savedX.value = panX.value;
      savedY.value = panY.value;
    })
    .onUpdate((event) => {
      const next = Math.min(4, Math.max(1, savedScale.value * event.scale));
      const change = next / savedScale.value;
      const focusX = event.focalX - width / 2;
      const focusY = event.focalY - height / 2;
      const moved = clampPan(focusX - change * (focusX - savedX.value), focusY - change * (focusY - savedY.value), next, width, height);
      panX.value = moved.x;
      panY.value = moved.y;
      scale.value = next;
    })
    .onEnd(() => {
      if (scale.value <= 1.02) {
        reset();
        return;
      }
      savedScale.value = scale.value;
      const moved = clampPan(panX.value, panY.value, scale.value, width, height);
      panX.value = moved.x;
      panY.value = moved.y;
      savedX.value = moved.x;
      savedY.value = moved.y;
    });
  const pan = Gesture.Pan()
    .maxPointers(1)
    .minDistance(1)
    .onUpdate((event) => {
      if (scale.value <= 1) return;
      const moved = clampPan(savedX.value + event.translationX, savedY.value + event.translationY, scale.value, width, height);
      panX.value = moved.x;
      panY.value = moved.y;
    })
    .onEnd(() => {
      savedX.value = panX.value;
      savedY.value = panY.value;
    });
  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .maxDelay(220)
    .onEnd(() => {
      if (scale.value > 1.05) {
        reset();
        return;
      }
      scale.value = withTiming(2.5, { duration: 160 });
      savedScale.value = 2.5;
    });
  const imageStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: panX.value }, { translateY: panY.value }, { scale: scale.value }],
  }));
  return (
    <GestureDetector gesture={Gesture.Simultaneous(pinch, pan, doubleTap)}>
      <Animated.View collapsable={false} style={[{ width, height }, imageStyle]}>
        <Image source={uri} contentFit="contain" cachePolicy="memory-disk" style={{ width, height }} />
      </Animated.View>
    </GestureDetector>
  );
}

function WebZoom({ uri, zoomed, desktop, onToggle }: { uri: string; zoomed: boolean; desktop: boolean; onToggle: () => void }) {
  return (
    <View style={[styles.webFrame, zoomed ? styles.webFrameZoomed : null]}>
      {createElement('img', {
        src: uri,
        alt: 'Inspection photo',
        onClick: desktop ? onToggle : undefined,
        onDoubleClick: desktop ? undefined : onToggle,
        style: {
          width: zoomed ? '200%' : '100%',
          height: zoomed ? '200%' : '100%',
          objectFit: 'contain',
          cursor: desktop ? (zoomed ? 'zoom-out' : 'zoom-in') : 'default',
        },
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(20,16,12,0.94)', justifyContent: 'center', alignItems: 'center' },
  webFrame: { flex: 1, overflow: 'auto', alignItems: 'center', justifyContent: 'center' },
  webFrameZoomed: { alignItems: 'flex-start', justifyContent: 'flex-start' },
  hint: { color: '#e7e1d6', textAlign: 'center', marginBottom: 12 },
  close: {
    alignSelf: 'center',
    backgroundColor: theme.card,
    paddingHorizontal: 22,
    paddingVertical: 12,
    borderRadius: 12,
    marginBottom: 28,
  },
  closeText: { color: theme.text, fontWeight: '700' },
});
