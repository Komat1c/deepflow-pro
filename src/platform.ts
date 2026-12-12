/**
 * Runs BEFORE anything else (first import in main.ts):
 *  - on Android (Capacitor) installs the native bridge as window.deepflow
 *  - marks the page as "mobile" for the phone layout
 */
import { Capacitor } from '@capacitor/core';
import { createCapBridge } from './mobile/capBridge';

const native = Capacitor.isNativePlatform();
if (native && !window.deepflow) window.deepflow = createCapBridge();

const narrow = () => window.matchMedia('(max-width: 900px)').matches;
const root = document.documentElement;
if (native) root.classList.add('native');
const applyMobile = () => root.classList.toggle('mobile', native || narrow());
applyMobile();
window.addEventListener('resize', applyMobile);

export const isNative = native;
export const isMobileLayout = () => root.classList.contains('mobile');
