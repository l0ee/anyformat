import { formatFileSize } from './utils/formatFileSize';
import { decodeHeic, heicSources } from './engine/universal/heic';
import React, { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { Header } from './components/Header';
import { HeroHeader } from './components/HeroHeader';
import { LandingFeatures } from './components/LandingFeatures';
import { Dropzone } from './components/Dropzone';
import { PresetSelector } from './components/PresetSelector';
import { ControlPanel } from './components/ControlPanel';
import { ComparisonSlider } from './components/ComparisonSlider';
import { PaletteEditor } from './components/PaletteEditor';
import { CodeInspector } from './components/CodeInspector';
import { BatchQueue } from './components/BatchQueue';
import { Footer } from './components/Footer';
import { KeyboardShortcutsModal } from './components/KeyboardShortcutsModal';
import { UniversalDropzone } from './components/universal/UniversalDropzone';
import { UniversalQueue } from './components/universal/UniversalQueue';
import { usePdfExport } from './hooks/usePdfExport';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { getClipboardImages } from './components/clipboardPaste';
import { X } from 'lucide-react';

import { convertUniversalFile, preparedSvgDownload } from './engine/universal/converterEngine';
import { clearSvgTraceCache, prepareSvgTrace } from './engine/universal/svgTraceCache';
import {
  getDefaultExportTarget,
  getFileExtension,
  getUniqueFormatLabels,
  isSupportedSourceExtension,
  isSupportedConversion,
  supportsImageExportSettings,
  MAX_FILE_SIZE_BYTES,
  MAX_FILE_SIZE_LABEL,
  SUPPORTED_FORMATS,
  UniversalTaskItem,
  ImageExportOptions,
  VECTOR_STUDIO_INPUT_FORMATS,
} from './engine/universal/types';
import { getPdfPageCount } from './engine/pdfConverter';
import { pngPdfWorkerClient } from './workers/pngPdfWorkerClient';
import { assertRasterDecodeBudget } from './utils/imageDecodeLimits';
import { getImageExportErrors } from './engine/universal/imageTransform';
import { resetUniversalResult } from './utils/universalResultUtils';

import { traceWorkerClient } from './workers/traceWorkerClient';
import { extractPalette } from './engine/paletteExtractor';
import { optimizeSvgText } from './engine/svgOptimizer';
import { rasterizeSvgToBlob } from './engine/svgRasterizer';
import { exportBatchZip, downloadBlob } from './engine/zipExporter';

import {
  MonochromeOptions,
  ColorTracerOptions,
  OptimizeOptions,
  PaletteColor,
  PresetType,
  BatchItem,
} from './engine/types';

interface Toast {
  message: string;
  type: 'success' | 'error' | 'info';
}

const getPreferredMimeMap = (formats: readonly { mime: string; ext: string }[]): Record<string, string> =>
  Object.fromEntries(
    formats
      .filter((format, index) => formats.findIndex((candidate) => candidate.mime === format.mime) === index)
      .map((format) => [format.mime, format.ext])
  );

const VECTOR_MIME_TYPES = getPreferredMimeMap(VECTOR_STUDIO_INPUT_FORMATS);
const UNIVERSAL_MIME_TYPES = getPreferredMimeMap(Object.values(SUPPORTED_FORMATS));
const VECTOR_STUDIO_FORMAT_LABEL = getUniqueFormatLabels(VECTOR_STUDIO_INPUT_FORMATS).join(', ');

const MAX_QUEUE_CAPACITY = 100;

const isSupportedRasterFile = (file: File): boolean => {
  const extension = getFileExtension(file.name);
  return VECTOR_STUDIO_INPUT_FORMATS.some((format) => format.ext === extension || format.mime === file.type);
};

const getStoredTheme = (): boolean => {
  try {
    return localStorage.getItem('theme') === 'dark';
  } catch {
    return false;
  }
};

const setStoredTheme = (darkMode: boolean): void => {
  try {
    localStorage.setItem('theme', darkMode ? 'dark' : 'light');
  } catch {
    // Ignore storage errors in blocked/private browsing contexts
  }
};

export const App: React.FC = () => {
  const [darkMode, setDarkMode] = useState<boolean>(getStoredTheme);
  const [activeTab, setActiveTab] = useState<'single' | 'batch' | 'universal'>('universal');
  const [toast, setToast] = useState<Toast | null>(null);

  // Universal File Converter state
  const [universalItems, setUniversalItems] = useState<UniversalTaskItem[]>([]);
  const [isUniversalProcessing, setIsUniversalProcessing] = useState<boolean>(false);
  const [isUniversalStopping, setIsUniversalStopping] = useState(false);
  const [isUniversalZipExporting, setIsUniversalZipExporting] = useState(false);
  const isUniversalZipExportingRef = useRef(false);

  // Single file state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [originalUrl, setOriginalUrl] = useState<string>('');
  const [tracingMode, setTracingMode] = useState<'monochrome' | 'color'>('color');
  const [selectedPreset, setSelectedPreset] = useState<PresetType>('photo');

  const [monoOpts, setMonoOpts] = useState<MonochromeOptions>({
    threshold: 128,
    invert: false,
    turdSize: 2,
    alphaMax: 1.0,
    optTolerance: 0.2,
    turnPolicy: 'minority',
    blackOnWhite: true,
    maxResolution: 1024,
  });

  const [colorOpts, setColorOpts] = useState<ColorTracerOptions>({
    numberOfColors: 8,
    quantization: 'kmeans',
    turdSize: 2,
    alphaMax: 1.0,
    blurRadius: 0,
    maxResolution: 1024,
  });

  const [optOpts, setOptOpts] = useState<OptimizeOptions>({
    precision: 2,
    removeComments: true,
    removeMetadata: true,
    minify: false,
  });
  const [debouncedOptOpts, setDebouncedOptOpts] = useState(optOpts);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedOptOpts(optOpts), 100);
    return () => clearTimeout(timer);
  }, [optOpts]);

  const [rawSvg, setRawSvg] = useState<string>('');
  const [optimizedResult, setOptimizedResult] = useState<{
    source: string;
    options: OptimizeOptions;
    svg: string;
  } | null>(null);
  const optimizedSvg = optimizedResult?.source === rawSvg ? optimizedResult.svg : '';
  const isOptimizationPending = Boolean(rawSvg) && (
    optimizedResult?.source !== rawSvg || optimizedResult.options !== optOpts
  );
  const [palette, setPalette] = useState<PaletteColor[]>([]);
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);

  // Batch mode state
  const [batchItems, setBatchItems] = useState<BatchItem[]>([]);
  const [isBatchProcessing, setIsBatchProcessing] = useState<boolean>(false);
  const [isBatchStopping, setIsBatchStopping] = useState(false);
  const [isBatchZipExporting, setIsBatchZipExporting] = useState(false);
  const isBatchZipExportingRef = useRef(false);
  const batchAbortControllerRef = useRef<AbortController | null>(null);
  const universalAbortControllerRef = useRef<AbortController | null>(null);
  const isBatchProcessingRef = useRef(false);
  const isUniversalProcessingRef = useRef(false);
  const singleProcessIdRef = useRef(0);
  const singleAbortControllerRef = useRef<AbortController | null>(null);
  const originalUrlRef = useRef('');
  const batchItemsRef = useRef<BatchItem[]>([]);
  const universalItemsRef = useRef<UniversalTaskItem[]>([]);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState<boolean>(false);

  const toastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!toast) return;
    const keepFocusClear = (event?: Event) => {
      const banner = toastRef.current;
      const panel = banner?.firstElementChild as HTMLElement | null;
      const focused = document.activeElement;
      if (!banner || !panel || !(focused instanceof HTMLElement)
        || focused === document.body || banner.contains(focused)) return;
      if (event?.type === 'scroll' && event.target instanceof Node && banner.contains(event.target)) return;

      // Recheck the normal position after focus, scrolling, resize or replacement.
      // Move the notification, never focus or the user's scroll position.
      banner.style.top = '';
      banner.style.bottom = '';
      panel.style.maxHeight = '';
      const focusTarget = focused instanceof HTMLInputElement && focused.type === 'file'
        ? focused.labels?.[0] ?? focused : focused;
      const control = focusTarget.getBoundingClientRect();
      const notification = panel.getBoundingClientRect();
      const gap = 8;
      if (control.right + gap <= notification.left || control.left - gap >= notification.right
        || control.bottom + gap <= notification.top || control.top - gap >= notification.bottom) return;

      const above = Math.max(0, Math.min(window.innerHeight, control.top) - gap * 2);
      const below = Math.max(0, window.innerHeight - Math.max(0, control.bottom) - gap * 2);
      const placeAbove = above >= below;
      banner.style.top = placeAbove ? `${gap}px` : 'auto';
      banner.style.bottom = placeAbove ? 'auto' : `${gap}px`;
      panel.style.maxHeight = `min(${placeAbove ? above : below}px, calc(100dvh - 16px))`;
    };
    keepFocusClear();
    document.addEventListener('focusin', keepFocusClear);
    document.addEventListener('scroll', keepFocusClear, true);
    window.addEventListener('resize', keepFocusClear);
    return () => {
      document.removeEventListener('focusin', keepFocusClear);
      document.removeEventListener('scroll', keepFocusClear, true);
      window.removeEventListener('resize', keepFocusClear);
    };
  }, [toast]);

  const showToast = useCallback((message: string, type: 'success' | 'error' | 'info' = 'info') => {
    if (toastTimeoutRef.current) {
      clearTimeout(toastTimeoutRef.current);
    }
    setToast({ message, type });
    toastTimeoutRef.current = setTimeout(() => {
      setToast(null);
      toastTimeoutRef.current = null;
    }, type === 'error' ? 6000 : 3000);
  }, []);

  // Dark mode effect
  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    setStoredTheme(darkMode);
  }, [darkMode]);

  useEffect(() => { originalUrlRef.current = originalUrl; }, [originalUrl]);
  useEffect(() => { batchItemsRef.current = batchItems; }, [batchItems]);
  useEffect(() => { universalItemsRef.current = universalItems; }, [universalItems]);
  useEffect(() => () => {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    singleAbortControllerRef.current?.abort();
    batchAbortControllerRef.current?.abort();
    universalAbortControllerRef.current?.abort();
    clearSvgTraceCache();
    pngPdfWorkerClient.dispose();
    if (originalUrlRef.current) URL.revokeObjectURL(originalUrlRef.current);
    batchItemsRef.current.forEach((item) => item.previewUrl && URL.revokeObjectURL(item.previewUrl));
    universalItemsRef.current.forEach((item) => {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
    });
    universalItemsRef.current = [];
  }, []);

  // Handle preset application
  const handlePresetSelect = (preset: PresetType) => {
    setSelectedPreset(preset);
    switch (preset) {
      case 'logo':
        setTracingMode('monochrome');
        setMonoOpts((prev) => ({ ...prev, threshold: 140, turdSize: 5, optTolerance: 0.1 }));
        break;
      case 'photo':
        setTracingMode('color');
        setColorOpts((prev) => ({ ...prev, numberOfColors: 16, turdSize: 1, blurRadius: 1 }));
        break;
      case 'clipart':
        setTracingMode('color');
        setColorOpts((prev) => ({ ...prev, numberOfColors: 5, turdSize: 10, blurRadius: 0 }));
        break;
    }
    showToast(`Preset "${preset}" applied`, 'info');
  };

  const optOptsRef = useRef(optOpts);
  useEffect(() => { optOptsRef.current = optOpts; }, [optOpts]);

  const processSingleFile = useCallback(async (processId: number) => {
    if (!selectedFile) return;
    if (processId !== singleProcessIdRef.current) return;

    singleAbortControllerRef.current?.abort();
    const abortController = new AbortController();
    singleAbortControllerRef.current = abortController;

    try {
      let rawResultSvg = '';
      let w = 0;
      let h = 0;

      if (tracingMode === 'monochrome') {
        const result = await traceWorkerClient.traceMonochrome(selectedFile, monoOpts, abortController.signal);
        if (processId !== singleProcessIdRef.current) return;
        rawResultSvg = result.svg;
        w = result.width;
        h = result.height;
        setPalette([]);
      } else {
        const result = await traceWorkerClient.traceColor(selectedFile, colorOpts, abortController.signal);
        if (processId !== singleProcessIdRef.current) return;
        rawResultSvg = result.svg;
        w = result.width;
        h = result.height;
        if (result.colors) {
          setPalette(result.colors);
        } else {
          const extPalette = await extractPalette(selectedFile, colorOpts.numberOfColors || 8);
          if (processId !== singleProcessIdRef.current) return;
          setPalette(extPalette);
        }
      }

      if (processId !== singleProcessIdRef.current) return;
      setRawSvg(rawResultSvg);
      setDimensions({ width: w, height: h });
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        return;
      }
      const msg = err instanceof Error ? err.message : 'Tracing error occurred';
      console.error('Tracing error:', err);
      if (processId === singleProcessIdRef.current) showToast(msg, 'error');
    } finally {
      if (processId === singleProcessIdRef.current) setIsProcessing(false);
    }
  }, [selectedFile, tracingMode, monoOpts, colorOpts, showToast]);

  // Start new files immediately. Only debounce edits to an existing trace.
  useEffect(() => {
    if (!selectedFile) return;

    const processId = ++singleProcessIdRef.current;
    setIsProcessing(true);

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (singleAbortControllerRef.current) {
      timer = setTimeout(() => processSingleFile(processId), 350);
    } else {
      void processSingleFile(processId);
    }

    return () => {
      clearTimeout(timer);
      singleAbortControllerRef.current?.abort();
    };
  // Optimization settings are intentionally excluded; the next effect updates only the SVG output.
  }, [selectedFile, tracingMode, monoOpts, colorOpts, processSingleFile]);

  // Optimize each new trace once, coalescing rapid cleanup setting changes.
  useEffect(() => {
    if (rawSvg) {
      const svg = optimizeSvgText(rawSvg, debouncedOptOpts);
      setOptimizedResult({ source: rawSvg, options: debouncedOptOpts, svg });
    }
  }, [rawSvg, debouncedOptOpts]);

  // Serialize bounded header checks so rapid additions preserve order and
  // consult the latest queue state before allocating any preview URLs.
  const intakeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const intakeVersionsRef = useRef({ single: 0, batch: 0, universal: 0 });
  const heicIntakeRef = useRef<AbortController | null>(null);
  const [preparingHeic, setPreparingHeic] = useState('');
  const pdfExport = usePdfExport(isUniversalProcessing || isUniversalZipExporting || !!preparingHeic);
  const universalBusy = isUniversalProcessing || pdfExport.busy;
  useEffect(() => () => {
    intakeVersionsRef.current.single++;
    intakeVersionsRef.current.batch++;
    intakeVersionsRef.current.universal++;
    heicIntakeRef.current?.abort();
  }, []);

  const scheduleFileIntake = (mode: 'single' | 'batch' | 'universal', files: File[]) => {
    if (mode === 'single') intakeVersionsRef.current.single++;
    const version = intakeVersionsRef.current[mode];
    intakeQueueRef.current = intakeQueueRef.current.then(async () => {
      const accepted: File[] = [];
      const errors: string[] = [];
      for (const file of files) {
        if (intakeVersionsRef.current[mode] !== version) return;
        try {
          // Byte-size rejection remains in the existing handlers. Avoid even
          // reading oversized files; SVG/PDF have no raster header to inspect.
          if (mode === 'universal' && file.size <= MAX_FILE_SIZE_BYTES && ['heic', 'heif'].includes(getFileExtension(file.name))) {
            if (accepted.length + universalItemsRef.current.length >= MAX_QUEUE_CAPACITY) {
              errors.push('HEIC skipped: queue full.');
              continue;
            }
            const controller = new AbortController();
            heicIntakeRef.current = controller;
            setPreparingHeic(file.name);
            try {
              accepted.push(await decodeHeic(file, controller.signal));
            } catch (error) {
              if (!controller.signal.aborted) throw error;
            } finally {
              heicIntakeRef.current = null;
              setPreparingHeic('');
            }
          } else {
            if (file.size <= MAX_FILE_SIZE_BYTES) await assertRasterDecodeBudget(file);
            accepted.push(file);
          }
        } catch (error) {
          errors.push(`${file.name}: ${error instanceof Error ? error.message : 'Image preflight failed.'}`);
        }
      }
      if (intakeVersionsRef.current[mode] !== version) return;
      if (accepted.length) validatedIntakeRef.current[mode](accepted);
      if (errors.length) showToast(errors.join(' '), 'error');
    }).catch((error) => {
      showToast(error instanceof Error ? error.message : 'Could not add files.', 'error');
    });
  };

  const handleSingleFileSelect = (files: FileList | File[]) => scheduleFileIntake('single', Array.from(files).slice(0, 1));
  const handleBatchFileSelect = (files: FileList | File[]) => scheduleFileIntake('batch', Array.from(files));
  const handleUniversalFilesAdded = (files: File[]) => scheduleFileIntake('universal', files);

  // Reset single file state and revoke Object URL
  const resetSingleFileState = () => {
    intakeVersionsRef.current.single++;
    singleProcessIdRef.current += 1;
    singleAbortControllerRef.current?.abort();
    singleAbortControllerRef.current = null;
    if (originalUrl) {
      URL.revokeObjectURL(originalUrl);
    }
    setSelectedFile(null);
    setOriginalUrl('');
    setRawSvg('');
    setOptimizedResult(null);
    setPalette([]);
    setDimensions({ width: 0, height: 0 });
  };

  // Handle single file drop
  const handleValidatedSingleFileSelect = (files: File[]) => {
    const file = files[0];
    if (file && isSupportedRasterFile(file)) {
      if (file.size > MAX_FILE_SIZE_BYTES) {
        showToast(`${file.name} exceeded the ${MAX_FILE_SIZE_LABEL} limit.`, 'error');
        return;
      }
      resetSingleFileState();
      setSelectedFile(file);
      const url = URL.createObjectURL(file);
      setOriginalUrl(url);
      showToast(`Loaded ${file.name}`, 'info');
    } else if (file) {
      showToast(`Unsupported file. Choose a ${VECTOR_STUDIO_FORMAT_LABEL} image.`, 'error');
    }
  };

  // Handle batch file drop
  const handleValidatedBatchFileSelect = (files: File[]) => {
    const selectedFiles = Array.from(files);
    const supportedFiles = selectedFiles.filter(isSupportedRasterFile);
    const rejectedFormatCount = selectedFiles.length - supportedFiles.length;

    const validFiles = supportedFiles.filter((file) => file.size <= MAX_FILE_SIZE_BYTES);
    const oversizedCount = supportedFiles.length - validFiles.length;

    if (oversizedCount > 0) {
      showToast(
        `${oversizedCount} file${oversizedCount === 1 ? '' : 's'} exceeded the ${MAX_FILE_SIZE_LABEL} limit and ${oversizedCount === 1 ? 'was' : 'were'} skipped.`,
        'error'
      );
    }

    if (validFiles.length === 0) {
      if (rejectedFormatCount > 0 && oversizedCount === 0) {
        showToast(`No supported images found. Choose ${VECTOR_STUDIO_FORMAT_LABEL} files.`, 'error');
      }
      return;
    }

    const availableCapacity = Math.max(0, MAX_QUEUE_CAPACITY - batchItemsRef.current.length);
    const acceptedFiles = validFiles.slice(0, availableCapacity);
    const overCapCount = validFiles.length - acceptedFiles.length;

    const newItems: BatchItem[] = acceptedFiles.map((file) => ({
      id: Math.random().toString(36).substring(2, 9),
      file,
      name: file.name,
      status: 'idle',
      progress: 0,
      previewUrl: URL.createObjectURL(file),
    }));

    if (newItems.length > 0) {
      batchItemsRef.current = [...batchItemsRef.current, ...newItems];
      setBatchItems((prev) => [...prev, ...newItems]);
    }

    if (overCapCount > 0) {
      showToast(
        `Accepted ${acceptedFiles.length} image${acceptedFiles.length === 1 ? '' : 's'}; skipped ${overCapCount} file${overCapCount === 1 ? '' : 's'} (${overCapCount} over the 100-file queue limit).`,
        'error'
      );
    } else if (rejectedFormatCount > 0) {
      showToast(
        `Added ${newItems.length} image${newItems.length === 1 ? '' : 's'}; skipped ${rejectedFormatCount} unsupported file${rejectedFormatCount === 1 ? '' : 's'}.`,
        'error'
      );
    } else {
      showToast(`Added ${newItems.length} file(s) to queue`, 'info');
    }
  };

  const handleRemoveBatchItem = (id: string) => {
    setBatchItems((prev) => {
      const item = prev.find((i) => i.id === id);
      if (item?.previewUrl) {
        URL.revokeObjectURL(item.previewUrl);
      }
      return prev.filter((i) => i.id !== id);
    });
  };

  const handleClearBatchQueue = () => {
    intakeVersionsRef.current.batch++;
    batchItems.forEach((item) => {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    });
    batchItemsRef.current = [];
    setBatchItems([]);
    showToast('Batch queue cleared', 'info');
  };

  // Run Batch Processing
  const stopBatchProcess = () => {
    if (!batchAbortControllerRef.current) return;
    setIsBatchStopping(true);
    batchAbortControllerRef.current.abort();
  };

  const startBatchProcess = async (targetIds?: string[] | unknown) => {
    if (isBatchProcessingRef.current) return;
    isBatchProcessingRef.current = true;
    setIsBatchProcessing(true);
    setIsBatchStopping(false);
    const controller = new AbortController();
    batchAbortControllerRef.current = controller;
    const processedIds = new Set<string>();
    const ids = Array.isArray(targetIds) ? targetIds : undefined;

    const finalStatuses = new Map<string, 'idle' | 'processing' | 'completed' | 'error'>();
    batchItemsRef.current.forEach((item) => finalStatuses.set(item.id, item.status));

    const runWorker = async () => {
      while (!controller.signal.aborted) {
        const nextItem = batchItemsRef.current.find(
          (item) => item.status !== 'completed' && item.status !== 'processing' && !processedIds.has(item.id) && (ids ? ids.includes(item.id) : true)
        );
        if (!nextItem) break;

        // Claim synchronously before yielding; React state/ref synchronization
        // is not a lock and another runner may still see this item as idle.
        processedIds.add(nextItem.id);
        const currentId = nextItem.id;
        const currentFile = nextItem.file;

        setBatchItems((current) => {
          const updated = current.map((item) =>
            item.id === currentId
              ? { ...item, status: 'processing' as const, progress: 20, stage: 'Reading image…', error: undefined }
              : item
          );
          batchItemsRef.current = updated;
          return updated;
        });

        try {
          controller.signal.throwIfAborted();
          setBatchItems((current) => current.map((item) => item.id === currentId ? { ...item, stage: 'Tracing shapes…' } : item));
          let svgRes = '';
          let width = 0;
          let height = 0;
          if (tracingMode === 'monochrome') {
            const res = await traceWorkerClient.traceMonochrome(currentFile, monoOpts, controller.signal, optOptsRef.current);
            svgRes = res.svg;
            width = res.width;
            height = res.height;
          } else {
            const res = await traceWorkerClient.traceColor(currentFile, colorOpts, controller.signal, optOptsRef.current);
            svgRes = res.svg;
            width = res.width;
            height = res.height;
          }

          controller.signal.throwIfAborted();
          finalStatuses.set(currentId, 'completed');

          setBatchItems((current) => {
            const updated = current.map((item) =>
              item.id === currentId
                ? {
                    ...item,
                    svgResult: svgRes,
                    resultSize: new Blob([svgRes]).size,
                    status: 'completed' as const,
                    progress: 100,
                    stage: undefined,
                    width,
                    height,
                  }
                : item
            );
            batchItemsRef.current = updated;
            return updated;
          });
        } catch (err: unknown) {
          if (controller.signal.aborted) {
            finalStatuses.set(currentId, 'idle');
            setBatchItems((current) => {
              const updated = current.map((item) => item.id === currentId ? { ...item, status: 'idle' as const, progress: 0, stage: undefined, error: undefined } : item);
              batchItemsRef.current = updated;
              return updated;
            });
            break;
          }
          const errMsg = err instanceof Error ? err.message : 'Tracing failed';
          finalStatuses.set(currentId, 'error');

          setBatchItems((current) => {
            const updated = current.map((item) =>
              item.id === currentId
                ? { ...item, status: 'error' as const, stage: undefined, error: errMsg }
                : item
            );
            batchItemsRef.current = updated;
            return updated;
          });
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: traceWorkerClient.concurrency }, runWorker));
    } finally {
      isBatchProcessingRef.current = false;
      setIsBatchProcessing(false);
      setIsBatchStopping(false);
      batchAbortControllerRef.current = null;
    }

    if (controller.signal.aborted) {
      showToast('Processing stopped. Completed files are kept; remaining files are ready to resume.', 'info');
      return;
    }

    const failureCount = Array.from(finalStatuses.values()).filter((s) => s === 'error').length;
    showToast(
      failureCount > 0
        ? `Batch finished with ${failureCount} failed file${failureCount === 1 ? '' : 's'}.`
        : 'Batch conversion complete!',
      failureCount > 0 ? 'error' : 'success'
    );
  };

  // Color swap in palette editor
  const handlePaletteColorChange = (oldHex: string, newHex: string) => {
    if (!rawSvg) return;
    const oldRaw = oldHex.replace('#', '');
    const newRaw = newHex.replace('#', '');

    const regexHash = new RegExp(`#${oldRaw}`, 'gi');
    const regexLayer = new RegExp(`layer-${oldRaw}`, 'gi');

    const updatedSvg = rawSvg
      .replace(regexHash, newHex.startsWith('#') ? newHex : `#${newHex}`)
      .replace(regexLayer, `layer-${newRaw}`);

    setRawSvg(updatedSvg);
    setPalette((prev) =>
      prev.map((c) => (c.hex.toLowerCase() === oldHex.toLowerCase() ? { ...c, hex: newHex } : c))
    );
    showToast(`Color updated: ${oldHex} -> ${newHex}`, 'success');
  };

  // Downloads
  const downloadSvgFile = () => {
    if (!optimizedSvg) return;
    const blob = new Blob([optimizedSvg], { type: 'image/svg+xml' });
    const fileName = `${selectedFile?.name.replace(/\.[^/.]+$/, '') || 'vector'}.svg`;
    downloadBlob(blob, fileName);
    showToast('SVG file downloaded!', 'success');
  };

  const downloadPngFile = async (scale: number) => {
    if (!optimizedSvg || isExporting) return;
    setIsExporting(true);
    try {
      const blob = await rasterizeSvgToBlob(optimizedSvg, {
        width: dimensions.width,
        height: dimensions.height,
        scale,
        format: 'png',
      });
      const fileName = `${selectedFile?.name.replace(/\.[^/.]+$/, '') || 'vector'}@${scale}x.png`;
      downloadBlob(blob, fileName);
      showToast(`PNG (${scale}x) downloaded!`, 'success');
    } catch (err) {
      console.error('Rasterize error:', err);
      showToast('PNG rasterization failed', 'error');
    } finally {
      setIsExporting(false);
    }
  };

  const downloadWebpFile = async (scale: number) => {
    if (!optimizedSvg || isExporting) return;
    setIsExporting(true);
    try {
      const blob = await rasterizeSvgToBlob(optimizedSvg, {
        width: dimensions.width,
        height: dimensions.height,
        scale,
        format: 'webp',
        quality: 0.92,
      });
      const fileName = `${selectedFile?.name.replace(/\.[^/.]+$/, '') || 'vector'}@${scale}x.webp`;
      downloadBlob(blob, fileName);
      showToast(`WebP (${scale}x) downloaded!`, 'success');
    } catch (err) {
      console.error('Rasterize error:', err);
      showToast('WebP rasterization failed', 'error');
    } finally {
      setIsExporting(false);
    }
  };

  // Universal File Handlers
  const handleValidatedUniversalFilesAdded = (files: File[]) => {
    const valid: Pick<UniversalTaskItem, 'file' | 'sourceExt' | 'targetExt'>[] = [];
    const oversized: File[] = [];
    const unsupported: File[] = [];
    const unavailable: File[] = [];

    files.forEach((file) => {
      const ext = getFileExtension(file.name);
      if (!isSupportedSourceExtension(ext)) {
        unsupported.push(file);
      } else if (file.size > MAX_FILE_SIZE_BYTES) {
        oversized.push(file);
      } else {
        const targetExt = getDefaultExportTarget(ext);
        if (!targetExt) unavailable.push(file);
        else valid.push({ file, sourceExt: ext, targetExt });
      }
    });

    if (oversized.length > 0) {
      showToast(
        `${oversized.length} file${oversized.length === 1 ? '' : 's'} exceeded the ${MAX_FILE_SIZE_LABEL} limit and ${oversized.length === 1 ? 'was' : 'were'} skipped.`,
        'error'
      );
    }
    if (unsupported.length > 0) {
      showToast(
        `${unsupported.length} unsupported file${unsupported.length === 1 ? '' : 's'} skipped.`,
        'error'
      );
    }
    if (unavailable.length > 0) {
      showToast(
        `${unavailable.length} file${unavailable.length === 1 ? '' : 's'} had no supported default output format and ${unavailable.length === 1 ? 'was' : 'were'} skipped.`,
        'error'
      );
    }

    const availableCapacity = Math.max(0, MAX_QUEUE_CAPACITY - universalItemsRef.current.length);
    const acceptedFiles = valid.slice(0, availableCapacity);
    const overCapCount = valid.length - acceptedFiles.length;

    // All source/target metadata is validated before allocating preview URLs.
    const newTasks: UniversalTaskItem[] = acceptedFiles.map(({ file, sourceExt, targetExt }) => ({
      id: Math.random().toString(36).substring(2, 9),
      file,
      name: file.name,
      ...heicSources.get(file),
      sourceExt,
      targetExt,
      status: 'idle',
      progress: 0,
      previewUrl: file.type.startsWith('image/') || SUPPORTED_FORMATS[sourceExt].category === 'image' ? URL.createObjectURL(file) : undefined,
      pageNumber: sourceExt === 'pdf' ? 1 : undefined,
    }));

    if (newTasks.length > 0) {
      universalItemsRef.current = [...universalItemsRef.current, ...newTasks];
      setUniversalItems((prev) => [...prev, ...newTasks]);

      // Read PDF page counts asynchronously with controlled concurrency (max 2 parallel tasks)
      const pdfTasks = newTasks.filter((task) => task.sourceExt === 'pdf');
      if (pdfTasks.length > 0) {
        (async () => {
          const queue = [...pdfTasks];
          const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
            while (queue.length > 0) {
              const task = queue.shift();
              if (!task) break;
              try {
                const numPages = await getPdfPageCount(task.file);
                setUniversalItems((current) =>
                  current.map((item) =>
                    item.id === task.id ? { ...item, pageCount: numPages } : item
                  )
                );
              } catch (err) {
                console.warn(`Failed to read PDF page count for ${task.name}:`, err);
                const message = err instanceof Error ? err.message : 'Invalid PDF document';
                setUniversalItems((current) =>
                  current.map((item) =>
                    item.id === task.id
                      ? { ...item, status: 'error', error: message }
                      : item
                  )
                );
              }
            }
          });
          await Promise.all(workers);
        })();
      }
    }

    if (overCapCount > 0) {
      showToast(
        `Accepted ${acceptedFiles.length} file${acceptedFiles.length === 1 ? '' : 's'}; skipped ${overCapCount} file${overCapCount === 1 ? '' : 's'} (${overCapCount} over the 100-file queue limit).`,
        'error'
      );
    } else if (newTasks.length > 0 && oversized.length === 0 && unsupported.length === 0 && unavailable.length === 0) {
      showToast(`Added ${newTasks.length} file(s) to AnyFormat`, 'info');
    }
  };

  const handleUniversalPageChange = (id: string, pageNumber: number) => {
    if (isUniversalProcessingRef.current || pdfExport.busy) return;
    const updated = universalItemsRef.current.map((item) => {
      if (item.id !== id || item.pageNumber === pageNumber) return item;
      if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
      return { ...resetUniversalResult(item), pageNumber };
    });
    universalItemsRef.current = updated;
    setUniversalItems(updated);
  };

  const handleUniversalTargetChange = (id: string, targetExt: string) => {
    if (isUniversalProcessingRef.current || pdfExport.busy) return;
    const updated = universalItemsRef.current.map((item) => {
      if (item.id !== id || item.targetExt === targetExt || !isSupportedConversion(item.sourceExt, targetExt)) return item;
      if (targetExt === 'svg' && SUPPORTED_FORMATS[item.sourceExt].category === 'image') {
        void prepareSvgTrace(item.file);
      }
      if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
      return { ...resetUniversalResult(item), targetExt, imageOptions: targetExt === 'png' && item.imageOptions
        ? { ...item.imageOptions, targetBytes: undefined } : item.imageOptions };
    });
    universalItemsRef.current = updated;
    setUniversalItems(updated);
  };

  const handleUniversalApplyAllTarget = (targetExt: string) => {
    if (isUniversalProcessingRef.current || pdfExport.busy) return;
    const supportsEveryItem = universalItemsRef.current.every((item) =>
      isSupportedConversion(item.sourceExt, targetExt)
    );
    if (!supportsEveryItem) {
      showToast(`.${targetExt.toUpperCase()} is not available for every queued source file.`, 'error');
      return;
    }
    const updated = universalItemsRef.current.map((item) => {
      if (item.targetExt === targetExt) return item;
      if (targetExt === 'svg' && SUPPORTED_FORMATS[item.sourceExt].category === 'image') {
        void prepareSvgTrace(item.file);
      }
      if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
      return { ...resetUniversalResult(item), targetExt, imageOptions: targetExt === 'png' && item.imageOptions
        ? { ...item.imageOptions, targetBytes: undefined } : item.imageOptions };
    });
    universalItemsRef.current = updated;
    setUniversalItems(updated);
    showToast(`Set all target formats to .${targetExt.toUpperCase()}`, 'info');
  };

  const handleRemoveUniversalItem = (id: string) => {
    if (pdfExport.busy) return;
    pdfExport.reset();
    setUniversalItems((prev) => {
      const item = prev.find((i) => i.id === id);
      if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
      if (item?.resultUrl) URL.revokeObjectURL(item.resultUrl);
      return prev.filter((i) => i.id !== id);
    });
  };

  const handleClearCompletedUniversal = () => {
    if (pdfExport.busy) return;
    clearSvgTraceCache();
    pdfExport.reset();
    setUniversalItems((prev) => {
      prev.forEach((item) => {
        if (item.status === 'completed') {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
          if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
        }
      });
      return prev.filter((item) => item.status !== 'completed');
    });
  };

  const handleRetryFailedUniversal = () => {
    if (isUniversalProcessingRef.current || pdfExport.busy) return;

    const failedIds = universalItemsRef.current
      .filter((item) => item.status === 'error')
      .map((item) => item.id);
    if (failedIds.length === 0) return;

    const updated = universalItemsRef.current.map((item) =>
      failedIds.includes(item.id)
        ? { ...item, status: 'idle' as const, error: undefined, progress: 0 }
        : item
    );
    universalItemsRef.current = updated;
    setUniversalItems(updated);

    startUniversalConversion(failedIds);
  };

  const handleClearUniversalQueue = () => {
    if (pdfExport.busy) return;
    pdfExport.reset();
    universalAbortControllerRef.current?.abort();
    heicIntakeRef.current?.abort();
    clearSvgTraceCache();
    pngPdfWorkerClient.dispose();
    intakeVersionsRef.current.universal++;
    universalItems.forEach((item) => {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
    });
    universalItemsRef.current = [];
    setUniversalItems([]);
    showToast('AnyFormat queue cleared', 'info');
  };

  const renameOutputs = (prefix: string) => {
    if (isUniversalProcessingRef.current || pdfExport.busy) return;
    const updated = universalItemsRef.current.map((item, index) => {
      const outputStem = prefix ? prefix + '-' + String(index + 1).padStart(3, '0') : undefined;
      const original = item.name.replace(/\.[^/.]+$/, '') + (item.pageNumber && item.pageNumber > 1 ? '_p' + item.pageNumber : '');
      return { ...item, outputStem, resultFilename: item.resultBlob ? (outputStem ?? original) + '.' + item.targetExt : undefined };
    });
    universalItemsRef.current = updated;
    setUniversalItems(updated);
  };

  const handleImageOptionsChange = (id: string, options: ImageExportOptions, applyAll = false, target?: string) => {
    if (isUniversalProcessingRef.current || pdfExport.busy) return;
    if (applyAll && Object.keys(getImageExportErrors(options)).length > 0) return;
    const updated = universalItemsRef.current.map((item) => {
      const compatible = supportsImageExportSettings(item.sourceExt, target ?? item.targetExt);
      if (!compatible || (!applyAll && item.id !== id)) return item;
      const targetExt = target ?? item.targetExt;
      const imageOptions = { ...options };
      if (targetExt === 'png') delete imageOptions.targetBytes;
      if (item.resultUrl) URL.revokeObjectURL(item.resultUrl);
      return { ...resetUniversalResult(item), targetExt, imageOptions };
    });
    universalItemsRef.current = updated;
    setUniversalItems(updated);
  };

  const startUniversalConversion = async (targetIds?: string[] | unknown) => {
    if (isUniversalProcessingRef.current || pdfExport.busy) return;
    const ids = Array.isArray(targetIds) ? targetIds : undefined;
    const invalidItem = universalItemsRef.current.find((item) => item.status === 'idle'
      && (!ids || ids.includes(item.id))
      && supportsImageExportSettings(item.sourceExt, item.targetExt)
      && Object.keys(getImageExportErrors(item.imageOptions)).length > 0);
    if (invalidItem) {
      showToast(`Fix image settings for ${invalidItem.name} before converting.`, 'error');
      return;
    }
    isUniversalProcessingRef.current = true;
    setIsUniversalProcessing(true);
    setIsUniversalStopping(false);
    const controller = new AbortController();
    universalAbortControllerRef.current = controller;

    // React may not have committed the previous row yet on a cache hit or immediate error.
    const claimed = new Set<string>();
    let processedCount = 0;
    let failedCount = 0;

    try {
      while (!controller.signal.aborted) {
        let nextTask: UniversalTaskItem | null = null;
        for (const item of universalItemsRef.current) {
          const isTargeted = ids ? ids.includes(item.id) : true;
          if (item.status === 'idle' && isTargeted && !claimed.has(item.id)) {
            claimed.add(item.id);
            nextTask = { ...item };
            break;
          }
        }

        if (!nextTask) break;

        const currentId = nextTask.id;
        const currentFile = nextTask.file;
        const currentTargetExt = nextTask.targetExt;
        const currentPageNumber = nextTask.pageNumber;

        setUniversalItems((current) =>
          current.map((i) =>
            i.id === currentId ? { ...i, status: 'processing', progress: 10, stage: 'Reading file…', error: undefined } : i
          )
        );

        try {
          controller.signal.throwIfAborted();
          const result = preparedSvgDownload(currentFile, currentTargetExt) ?? await convertUniversalFile(
            currentFile,
            currentTargetExt,
            (percent) => {
              if (controller.signal.aborted) return;
              setUniversalItems((current) =>
                current.map((i) => (i.id === currentId ? { ...i, progress: percent } : i))
              );
            },
            {
              pageNumber: currentPageNumber,
              image: { ...nextTask.imageOptions },
              signal: controller.signal,
              onStage: (stage) => {
                if (!controller.signal.aborted) setUniversalItems((current) => current.map((item) => item.id === currentId ? { ...item, stage } : item));
              },
            }
          );

          controller.signal.throwIfAborted();
          // A cleared or unmounted queue must not retain a late conversion URL.
          if (!universalItemsRef.current.some((item) => item.id === currentId)) continue;
          const resultUrl = URL.createObjectURL(result.blob);
          setUniversalItems((current) =>
            current.map((i) =>
              i.id === currentId
                ? {
                    ...i,
                    status: 'completed',
                    progress: 100,
                    stage: undefined,
                    resultBlob: result.blob,
                    resultFilename: i.outputStem ? i.outputStem + '.' + i.targetExt : result.filename,
                    resultUrl,
                    resultSize: result.blob.size,
                    imageOutput: result.imageOutput,
                  }
                : i
            )
          );

          processedCount++;
        } catch (err: unknown) {
          if (controller.signal.aborted) {
            setUniversalItems((current) => {
              const updated = current.map((item) => item.id === currentId ? { ...item, status: 'idle' as const, progress: 0, stage: undefined, error: undefined } : item);
              universalItemsRef.current = updated;
              return updated;
            });
            break;
          }
          failedCount++;
          const errorMsg = err instanceof Error ? err.message : 'Conversion failed';
          setUniversalItems((current) =>
            current.map((i) =>
              i.id === currentId ? { ...i, status: 'error', stage: undefined, error: errorMsg } : i
            )
          );
        }
      }
    } finally {
      isUniversalProcessingRef.current = false;
      setIsUniversalProcessing(false);
      setIsUniversalStopping(false);
      universalAbortControllerRef.current = null;
    }

    if (controller.signal.aborted) {
      showToast('Processing stopped. Completed files are kept; remaining files are ready to resume.', 'info');
      return;
    }

    if (failedCount > 0) {
      showToast(
        `Conversion finished with ${failedCount} failed file${failedCount === 1 ? '' : 's'}.`,
        'error'
      );
    } else if (processedCount === 1) {
      showToast('Conversion complete. Choose Download to save your file.', 'success');
    } else if (processedCount > 0) {
      showToast('AnyFormat conversion complete!', 'success');
    }
  };

  const downloadUniversalItem = (id: string) => {
    const item = universalItems.find((i) => i.id === id);
    if (item?.resultBlob) {
      const filename = item.resultFilename || `${item.name.replace(/\.[^/.]+$/, '')}.${item.targetExt}`;
      downloadBlob(item.resultBlob, filename);
      showToast(`Downloaded ${filename}`, 'success');
    }
  };

  const stopUniversalConversion = () => {
    if (!universalAbortControllerRef.current) return;
    setIsUniversalStopping(true);
    universalAbortControllerRef.current.abort();
  };

  const downloadBatchItem = (id: string) => {
    const item = batchItemsRef.current.find((entry) => entry.id === id);
    if (!item?.svgResult) return;
    const filename = `${item.name.replace(/\.[^/.]+$/, '')}.svg`;
    downloadBlob(new Blob([item.svgResult], { type: 'image/svg+xml' }), filename);
    showToast(`Downloaded ${filename}`, 'success');
  };

  const exportBatchZipFiles = async () => {
    if (isBatchZipExportingRef.current) return;
    const exportItems = batchItems
      .filter((item) => item.status === 'completed' && item.svgResult)
      .map((item) => ({
        filename: `${item.name.replace(/\.[^/.]+$/, '')}.svg`,
        content: item.svgResult!,
      }));

    if (exportItems.length === 0) return;
    isBatchZipExportingRef.current = true;
    setIsBatchZipExporting(true);
    try {
      const zipBlob = await exportBatchZip(exportItems);
      downloadBlob(zipBlob, 'vectorized_batch.zip');
      showToast('Batch ZIP exported!', 'success');
    } catch (err) {
      console.error('ZIP export error:', err);
      showToast('Failed to export ZIP file', 'error');
    } finally {
      isBatchZipExportingRef.current = false;
      setIsBatchZipExporting(false);
    }
  };

  const exportUniversalZip = async () => {
    if (isUniversalZipExportingRef.current || pdfExport.busy) return;
    const exportItems = universalItems
      .filter((i) => i.status === 'completed' && i.resultBlob)
      .map((i) => ({
        filename: i.resultFilename || `${i.name.replace(/\.[^/.]+$/, '')}.${i.targetExt}`,
        content: i.resultBlob!,
      }));

    if (exportItems.length === 0) return;
    isUniversalZipExportingRef.current = true;
    setIsUniversalZipExporting(true);
    try {
      const zipBlob = await exportBatchZip(exportItems);
      downloadBlob(zipBlob, 'converted_files.zip');
      showToast('AnyFormat ZIP exported!', 'success');
    } catch (err) {
      console.error('ZIP export error:', err);
      showToast('Failed to export ZIP file', 'error');
    } finally {
      isUniversalZipExportingRef.current = false;
      setIsUniversalZipExporting(false);
    }
  };

  useKeyboardShortcuts({
    onHelp: () => setIsShortcutsOpen((prev) => !prev),
    onCommandK: () => setIsShortcutsOpen((prev) => !prev),
    onEscape: () => setIsShortcutsOpen(false),
    onNextTab: () => {
      setActiveTab((prev) => (prev === 'universal' ? 'single' : prev === 'single' ? 'batch' : 'universal'));
    },
    onPrevTab: () => {
      setActiveTab((prev) => (prev === 'universal' ? 'batch' : prev === 'batch' ? 'single' : 'universal'));
    },
    onTabSelect: (tabIndex) => {
      if (tabIndex === 1) setActiveTab('single');
      else if (tabIndex === 2) setActiveTab('batch');
      else if (tabIndex === 3) setActiveTab('universal');
    },
    onToggleTheme: () => setDarkMode((prev) => !prev),
    onConvert: () => {
      if (activeTab === 'universal') {
        if (!universalBusy && universalItems.length > 0) {
          if (!universalItems.some((item) => item.status === 'idle') && universalItems.some((item) => item.status === 'error')) {
            handleRetryFailedUniversal();
          } else {
            startUniversalConversion();
          }
        }
      } else if (activeTab === 'batch') {
        if (!isBatchProcessing && batchItems.length > 0) {
          startBatchProcess();
        }
      }
    },
  });

  const validatedIntakeRef = useRef({
    single: handleValidatedSingleFileSelect,
    batch: handleValidatedBatchFileSelect,
    universal: handleValidatedUniversalFilesAdded,
  });
  useEffect(() => {
    validatedIntakeRef.current = {
      single: handleValidatedSingleFileSelect,
      batch: handleValidatedBatchFileSelect,
      universal: handleValidatedUniversalFilesAdded,
    };
  });
  const handleSingleFileSelectRef = useRef(handleSingleFileSelect);
  const handleBatchFileSelectRef = useRef(handleBatchFileSelect);
  const handleUniversalFilesAddedRef = useRef(handleUniversalFilesAdded);

  useEffect(() => {
    handleSingleFileSelectRef.current = handleSingleFileSelect;
    handleBatchFileSelectRef.current = handleBatchFileSelect;
    handleUniversalFilesAddedRef.current = handleUniversalFilesAdded;
  });

  useEffect(() => {
    const handleWindowPaste = (e: ClipboardEvent) => {
      const mimeMap = activeTab === 'universal' ? UNIVERSAL_MIME_TYPES : VECTOR_MIME_TYPES;
      const files = getClipboardImages(e, mimeMap);
      if (files.length === 0) return;

      e.preventDefault();
      if (activeTab === 'single') {
        handleSingleFileSelectRef.current([files[0]]);
      } else if (activeTab === 'batch') {
        if (!isBatchProcessing) {
          handleBatchFileSelectRef.current(files);
        }
      } else if (activeTab === 'universal') {
        if (!universalBusy) {
          handleUniversalFilesAddedRef.current(files);
        }
      }
    };

    window.addEventListener('paste', handleWindowPaste);
    return () => window.removeEventListener('paste', handleWindowPaste);
  }, [activeTab, isBatchProcessing, universalBusy]);

  const hasActiveFiles = activeTab === 'single' ? Boolean(selectedFile) : activeTab === 'batch' ? batchItems.length > 0 : universalItems.length > 0;

  return (
    <div className="app-shell relative isolate min-h-screen overflow-x-clip text-stone-900 transition-colors dark:text-white">
      <a href="#main-content" className="skip-link">
        Skip to converter
      </a>

      <Header
        darkMode={darkMode}
        setDarkMode={setDarkMode}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        onOpenShortcuts={() => setIsShortcutsOpen(true)}
      />

      {/* Toast Notification Banner */}
      {toast && (
        <div
          ref={toastRef}
          className="app-toast fixed inset-x-3 bottom-16 z-[60] flex justify-center sm:inset-x-auto sm:bottom-5 sm:right-5"
          role={toast.type === 'error' ? 'alert' : 'status'}
          aria-live={toast.type === 'error' ? 'assertive' : 'polite'}
          aria-atomic="true"
        >
          <div
            className={`flex max-h-[calc(100dvh-80px)] max-w-md items-start overflow-y-auto rounded-2xl border border-white/20 px-4 py-3 text-sm font-semibold text-white shadow-2xl backdrop-blur-xl sm:max-h-[calc(100dvh-36px)] ${
              toast.type === 'success'
                ? 'bg-emerald-700/95'
                : toast.type === 'error'
                ? 'bg-rose-700/95'
                : 'bg-indigo-700/95'
            }`}
          >
            <span className="min-w-0 wrap-anywhere py-3">{toast.message}</span>
            <button type="button" aria-label="Dismiss notification" onClick={() => {
              if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
              toastTimeoutRef.current = null;
              setToast(null);
            }} className="sticky top-1.5 ml-3 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-white hover:bg-white/20"><X aria-hidden="true" className="h-4 w-4" /></button>
          </div>
        </div>
      )}

      <main
        id="main-content"
        tabIndex={-1}
        className="app-main relative mx-auto max-w-7xl space-y-6 px-3 pb-8 pt-6 sm:space-y-8 sm:px-6 sm:pb-10 sm:pt-8 lg:px-8"
      >
        <HeroHeader activeTab={activeTab} compact={hasActiveFiles} />

        {activeTab !== 'universal' && (
          <div className="svg-workspace-options">
            <span>{activeTab === 'batch' ? 'Batch workspace · shared settings for all images' : 'Single-image workspace · live preview'}</span>
            <button type="button" onClick={() => setActiveTab(activeTab === 'batch' ? 'single' : 'batch')}>
              {activeTab === 'batch' ? 'Work on one image' : 'Work with multiple images'}
            </button>
          </div>
        )}

        {activeTab === 'single' ? (
          <div className="space-y-8">
            {!selectedFile ? (
              <Dropzone multiple onFileSelect={(files) => {
                if (files.length > 1) {
                  handleBatchFileSelect(files);
                  setActiveTab('batch');
                } else handleSingleFileSelect(files);
              }} />
            ) : (
              <div className="space-y-6">
                <div className="app-panel flex flex-col gap-3 rounded-2xl p-3 sm:flex-row sm:items-center sm:justify-between sm:p-4">
                  <div className="flex min-w-0 items-center gap-3">
                    <img
                      src={originalUrl}
                      alt={`Preview of ${selectedFile.name}`}
                      className="h-12 w-12 shrink-0 rounded-xl border border-stone-300/80 object-cover dark:border-slate-700"
                    />
                    <div className="min-w-0">
                      <h4 className="truncate text-sm font-bold text-stone-900 dark:text-slate-100">
                        {selectedFile.name}
                      </h4>
                      <p className="mt-0.5 text-xs text-stone-600 dark:text-slate-400">
                        {formatFileSize(selectedFile.size)} • {dimensions.width} x {dimensions.height} px
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={resetSingleFileState}
                    className="min-h-11 shrink-0 self-start rounded-xl border border-rose-300/80 bg-rose-100/60 px-4 py-2 text-xs font-bold text-rose-800 transition-colors hover:bg-rose-100 sm:self-auto dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950/70"
                  >
                    Change File
                  </button>
                </div>

                <PresetSelector
                  selectedPreset={selectedPreset}
                  onSelectPreset={handlePresetSelect}
                />

                <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                  <div className="lg:col-span-1 order-2 lg:order-1">
                    <ControlPanel
                      mode={tracingMode}
                      setMode={setTracingMode}
                      monoOpts={monoOpts}
                      setMonoOpts={setMonoOpts}
                      colorOpts={colorOpts}
                      setColorOpts={setColorOpts}
                    />
                  </div>

                  <div className="lg:col-span-2 space-y-6 order-1 lg:order-2">
                    {isProcessing ? (
                      <div
                        className="app-panel flex min-h-72 flex-col items-center justify-center rounded-2xl sm:min-h-[400px]"
                        role="status"
                        aria-live="polite"
                      >
                        <svg className="animate-spin w-10 h-10 text-indigo-600 mb-3" viewBox="0 0 24 24" fill="none">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                        </svg>
                        <span className="text-sm font-semibold text-slate-600 dark:text-slate-400">
                          Tracing curves & quantizing colors...
                        </span>
                      </div>
                    ) : (
                      <ComparisonSlider
                        originalUrl={originalUrl}
                        svgContent={optimizedSvg || rawSvg}
                      />
                    )}

                    {tracingMode === 'color' && (
                      <PaletteEditor colors={palette} onColorChange={handlePaletteColorChange} />
                    )}

                    <CodeInspector
                      sourceSize={selectedFile.size}
                      svgContent={optimizedSvg || rawSvg}
                      optOptions={optOpts}
                      setOptOptions={setOptOpts}
                      onDownloadSvg={downloadSvgFile}
                      onDownloadPng={downloadPngFile}
                      onDownloadWebp={downloadWebpFile}
                      isExporting={isExporting}
                      isProcessing={isProcessing || isOptimizationPending}
                      exportBaseName={selectedFile?.name.replace(/\.[^/.]+$/, '') || 'vector'}
                      exportWidth={dimensions.width}
                      exportHeight={dimensions.height}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : activeTab === 'batch' ? (
          <div className="space-y-6">
            <Dropzone onFileSelect={handleBatchFileSelect} multiple={true} disabled={isBatchProcessing} compact={batchItems.length > 0} />

            {batchItems.length > 0 && (
              <>
                <section aria-labelledby="batch-settings-heading" className="app-panel space-y-5 rounded-2xl p-4 text-stone-900 sm:p-5 dark:text-white">
                  <div>
                    <h2 id="batch-settings-heading" className="text-sm font-bold uppercase tracking-wider text-stone-900 dark:text-white">Batch settings</h2>
                    <p className="mt-1 text-xs text-stone-600 dark:text-slate-400">Choose a preset or tune the shared tracing controls before processing the queue.</p>
                  </div>
                  <PresetSelector
                    selectedPreset={selectedPreset}
                    onSelectPreset={handlePresetSelect}
                    disabled={isBatchProcessing}
                  />
                  <ControlPanel
                    mode={tracingMode}
                    setMode={setTracingMode}
                    monoOpts={monoOpts}
                    setMonoOpts={setMonoOpts}
                    colorOpts={colorOpts}
                    setColorOpts={setColorOpts}
                    disabled={isBatchProcessing}
                  />
                </section>
                <BatchQueue
                  items={batchItems}
                  onRemoveItem={handleRemoveBatchItem}
                  onClearQueue={handleClearBatchQueue}
                  onStartBatch={startBatchProcess}
                  onExportZip={exportBatchZipFiles}
                  isExportingZip={isBatchZipExporting}
                  isProcessing={isBatchProcessing}
                  isStopping={isBatchStopping}
                  onStop={stopBatchProcess}
                  onDownloadItem={downloadBatchItem}
                />
              </>
            )}
          </div>
        ) : (
          <div className="space-y-8">
            <UniversalDropzone onFilesAdded={handleUniversalFilesAdded} disabled={universalBusy} compact={universalItems.length > 0} />
            {preparingHeic && (
              <div className="app-panel flex items-center gap-3 rounded-xl px-4 text-sm">
                <p role="status" className="min-w-0 flex-1 truncate">Preparing {preparingHeic} locally…</p>
                <button type="button" className="min-h-11 font-semibold" onClick={() => heicIntakeRef.current?.abort()}>
                  Skip image
                </button>
              </div>
            )}

            {universalItems.length > 0 && (
              <UniversalQueue
                pdfExport={pdfExport}
                onRename={renameOutputs}
                onImageOptionsChange={handleImageOptionsChange}
                items={universalItems}
                onTargetFormatChange={handleUniversalTargetChange}
                onApplyAllTargetFormat={handleUniversalApplyAllTarget}
                onRemoveItem={handleRemoveUniversalItem}
                onClearQueue={handleClearUniversalQueue}
                onStartConversion={startUniversalConversion}
                onDownloadItem={downloadUniversalItem}
                onExportZip={exportUniversalZip}
                isExportingZip={isUniversalZipExporting}
                onOpenInStudio={(task) => {
                  handleSingleFileSelect([task.file]);
                  setActiveTab('single');
                }}
                onPageNumberChange={handleUniversalPageChange}
                onClearCompleted={handleClearCompletedUniversal}
                onRetryFailed={handleRetryFailedUniversal}
                isProcessing={isUniversalProcessing}
                isStopping={isUniversalStopping}
                onStop={stopUniversalConversion}
              />
            )}
          </div>
        )}
        {!hasActiveFiles && <LandingFeatures onSelectMode={(mode) => {
          setActiveTab(mode);
          document.getElementById('main-content')?.focus({ preventScroll: true });
          window.scrollTo({ top: 0, behavior: 'instant' });
        }} />}
      </main>
      <div className="relative z-10">
        <Footer />
      </div>

      <KeyboardShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
      />
    </div>
  );
};

export default App;
