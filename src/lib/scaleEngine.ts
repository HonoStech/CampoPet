/**
 * Motor de leitura e estabilização de balanças comerciais (Serial RS-232/USB-Serial e USB HID/WebUSB).
 * Compatível com protocolos Toledo/Prix (ST/US/GS/NT), Filizola, Urano, Elgin e USB HID POS Scale (Usage Page 0x8D).
 * Insere automaticamente na nota quando o peso permanece estável por 1,5 s (1500 ms).
 */

export const SCALE_STABILITY_MS = 1500;
export const SCALE_WEIGHT_TOLERANCE_KG = 0.005;
export const SCALE_MIN_WEIGHT_KG = 0.01;
export const SCALE_MAX_WEIGHT_KG = 300;

export type ScaleTransport = 'serial' | 'usb' | 'manual';

export interface ParsedScaleReading {
  weightKg: number;
  unit: 'kg' | 'g';
  stableFlag: boolean;
  raw: string;
}

export interface ScaleStabilityState {
  status: 'idle' | 'below_min' | 'unstable' | 'stabilizing' | 'committed';
  weightKg: number;
  anchorWeightKg: number | null;
  elapsedMs: number;
  progress: number;
  isStable: boolean;
  committed: boolean;
  shouldCommit: boolean;
  committedWeightKg: number | null;
}

export interface ScaleStabilityOptions {
  stabilityMs?: number;
  toleranceKg?: number;
  minWeightKg?: number;
}

export interface ScaleCapabilities {
  serial: boolean;
  hid: boolean;
  usb: boolean;
  anyHardwareApi: boolean;
}

export interface ScaleConnectionHandle {
  transport: 'serial' | 'usb';
  label: string;
  disconnect: () => Promise<void>;
}

export function roundWeightKg(value: number): number {
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

export function parseManualWeightKg(raw: string): number | null {
  const cleaned = raw.trim().replace(/\s+/g, '').replace(',', '.');
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num <= 0 || num > SCALE_MAX_WEIGHT_KG) return null;
  return roundWeightKg(num);
}

/**
 * Interpreta uma linha/quadro textual enviado por balanças Serial ou USB-Serial / Keyboard Wedge.
 * Exemplos aceitos:
 *   "ST,GS,+001.250kg"  -> 1.25 kg (estável)
 *   "US,GS,+001.240kg"  -> 1.24 kg (instável)
 *   "\x0201250\x03"     -> 1.25 kg (Toledo P03 em gramas)
 *   "P002.500"          -> 2.50 kg (Filizola)
 *   "1,350 kg"          -> 1.35 kg
 *   "850 g"             -> 0.85 kg
 *   "NNNNN" / "IIIII"   -> null (erro / peso negativo / sobrecarga)
 */
export function parseScaleFrame(
  rawInput: string,
  unitHint: 'kg' | 'g' = 'kg',
): ParsedScaleReading | null {
  if (!rawInput) return null;

  const cleaned = rawInput
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\u0002|\u0003/g, '')
    .trim();

  if (!cleaned) return null;

  // Códigos clássicos de erro/sobrecarga em balanças Toledo/Filizola
  if (/^(NNNNN|IIIII|SSSSS|-----|\.\.\.\.\.|ERR)/i.test(cleaned)) {
    return null;
  }

  const upper = cleaned.toUpperCase();
  const hasExplicitUnstable =
    /(^|[\s,;])(US|UNSTABLE|INST)([\s,;]|$)/i.test(upper) || upper.startsWith('US,');
  const hasExplicitStable =
    /(^|[\s,;])(ST|EST|ESTAVEL)([\s,;]|$)/i.test(upper) || upper.startsWith('ST,');
  const stableFlag = !hasExplicitUnstable && (hasExplicitStable || true);

  // Quadro numérico puro de 5 ou 6 dígitos (ex.: Toledo P03 = gramas inteiras "01250")
  if (/^\d{5,6}$/.test(cleaned)) {
    const grams = Number(cleaned);
    if (!Number.isFinite(grams) || grams < 0) return null;
    const weightKg = roundWeightKg(grams / 1000);
    if (weightKg > SCALE_MAX_WEIGHT_KG) return null;
    return {
      weightKg,
      unit: 'g',
      stableFlag,
      raw: cleaned,
    };
  }

  // Extrai número com sinal opcional e unidade opcional (kg ou g)
  const match = cleaned.match(/([+-]?\s*\d{1,4}(?:[.,]\d{1,4})?)\s*(kg|g)?\b/i);
  if (!match) return null;

  const numStr = match[1].replace(/\s+/g, '').replace(',', '.');
  const value = Number(numStr);
  if (!Number.isFinite(value) || value < 0) return null;

  const detectedUnit = (match[2] || unitHint).toLowerCase() === 'g' ? 'g' : 'kg';
  const weightKg = roundWeightKg(detectedUnit === 'g' ? value / 1000 : value);

  if (weightKg > SCALE_MAX_WEIGHT_KG) return null;

  return {
    weightKg,
    unit: detectedUnit,
    stableFlag,
    raw: cleaned,
  };
}

/**
 * Interpreta relatório binário USB HID POS Scale (Usage Page 0x8D).
 * Formato padrão USB-IF:
 *   byte 0: reportId (tipicamente 0x03 ou 0x02) ou status se sem reportId
 *   status byte:
 *     0x01 = fault, 0x02 = zero, 0x03 = in motion (instável), 0x04 = stable (estável),
 *     0x05 = under zero, 0x06 = over weight, 0x07 = requires calibration, 0x08 = requires rezeroing
 *   unit byte: 0x02 = gramas, 0x03 = kg
 *   scaling byte (int8): potência de 10 (ex.: -3 => * 10^-3)
 *   data bytes: uint16 little-endian
 */
export function parseHidScaleReport(bytes: Uint8Array): ParsedScaleReading | null {
  if (!bytes || bytes.length < 5) return null;

  // Detecta se existe byte de reportId no início (comprimento >= 6)
  const hasReportId = bytes.length >= 6 && (bytes[0] === 0x02 || bytes[0] === 0x03 || bytes[0] === 0x01);
  const offset = hasReportId ? 1 : 0;

  const statusByte = bytes[offset];
  const unitByte = bytes[offset + 1];
  const scalingRaw = bytes[offset + 2];
  const scaling = scalingRaw > 127 ? scalingRaw - 256 : scalingRaw;
  const rawWeight = bytes[offset + 3] | (bytes[offset + 4] << 8);

  // Status de erro ou sobrecarga
  if (statusByte === 0x01 || statusByte === 0x05 || statusByte === 0x06 || statusByte === 0x07 || statusByte === 0x08) {
    return null;
  }

  const isZero = statusByte === 0x02;
  const stableFlag = statusByte === 0x04 || isZero;
  const scaled = rawWeight * Math.pow(10, scaling);

  if (!Number.isFinite(scaled) || scaled < 0) return null;

  let weightKg: number;
  let unit: 'kg' | 'g' = 'kg';

  if (unitByte === 0x02) {
    unit = 'g';
    weightKg = roundWeightKg(scaled / 1000);
  } else if (unitByte === 0x03) {
    unit = 'kg';
    weightKg = roundWeightKg(scaled);
  } else {
    // Fallback conservador: assume kg se <= 300, senão gramas
    if (scaled > SCALE_MAX_WEIGHT_KG) {
      unit = 'g';
      weightKg = roundWeightKg(scaled / 1000);
    } else {
      unit = 'kg';
      weightKg = roundWeightKg(scaled);
    }
  }

  if (weightKg > SCALE_MAX_WEIGHT_KG) return null;

  return {
    weightKg,
    unit,
    stableFlag,
    raw: Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' '),
  };
}

/**
 * Máquina de estados determinística que garante:
 * 1) O peso precisa ficar >= minWeightKg e dentro de ±toleranceKg com stableFlag !== false.
 * 2) Após exatamente stabilityMs (padrão 1500 ms), dispara shouldCommit = true UMA ÚNICA VEZ.
 * 3) Só re-arma para nova inserção automática quando o peso voltar abaixo de minWeightKg (retirar o produto da balança) ou reset().
 */
export function createScaleStabilityTracker(options: ScaleStabilityOptions = {}) {
  const stabilityMs = options.stabilityMs ?? SCALE_STABILITY_MS;
  const toleranceKg = options.toleranceKg ?? SCALE_WEIGHT_TOLERANCE_KG;
  const minWeightKg = options.minWeightKg ?? SCALE_MIN_WEIGHT_KG;

  let anchorWeightKg: number | null = null;
  let stableSinceMs: number | null = null;
  let committed = false;
  let committedWeightKg: number | null = null;
  let lastWeightKg = 0;

  function reset() {
    anchorWeightKg = null;
    stableSinceMs = null;
    committed = false;
    committedWeightKg = null;
    lastWeightKg = 0;
  }

  function update(reading: {
    weightKg: number;
    stableFlag?: boolean;
    nowMs: number;
  }): ScaleStabilityState {
    const weightKg = roundWeightKg(Math.max(0, reading.weightKg));
    const stableFlag = reading.stableFlag !== false;
    lastWeightKg = weightKg;

    if (weightKg < minWeightKg) {
      // Produto removido da balança: zera o ciclo e libera próxima pesagem automática
      anchorWeightKg = null;
      stableSinceMs = null;
      committed = false;
      committedWeightKg = null;
      return {
        status: weightKg === 0 ? 'idle' : 'below_min',
        weightKg,
        anchorWeightKg: null,
        elapsedMs: 0,
        progress: 0,
        isStable: false,
        committed: false,
        shouldCommit: false,
        committedWeightKg: null,
      };
    }

    if (!stableFlag) {
      anchorWeightKg = weightKg;
      stableSinceMs = null;
      return {
        status: 'unstable',
        weightKg,
        anchorWeightKg,
        elapsedMs: 0,
        progress: 0,
        isStable: false,
        committed,
        shouldCommit: false,
        committedWeightKg,
      };
    }

    if (
      anchorWeightKg === null ||
      stableSinceMs === null ||
      Math.abs(weightKg - anchorWeightKg) > toleranceKg
    ) {
      // Novo peso ou variação acima da tolerância: reinicia contagem de 1,5 s
      anchorWeightKg = weightKg;
      stableSinceMs = reading.nowMs;
      // Se já tinha inserido um item diferente e a pessoa colocou novo peso sem zerar, não re-insere automaticamente até tirar o produto
      return {
        status: committed ? 'committed' : 'stabilizing',
        weightKg,
        anchorWeightKg,
        elapsedMs: 0,
        progress: committed ? 1 : 0,
        isStable: committed,
        committed,
        shouldCommit: false,
        committedWeightKg,
      };
    }

    const elapsedMs = Math.max(0, reading.nowMs - stableSinceMs);
    const progress = Math.min(1, stabilityMs > 0 ? elapsedMs / stabilityMs : 1);

    if (elapsedMs >= stabilityMs) {
      const shouldCommit = !committed;
      if (shouldCommit) {
        committed = true;
        committedWeightKg = weightKg;
      }
      return {
        status: 'committed',
        weightKg,
        anchorWeightKg,
        elapsedMs,
        progress: 1,
        isStable: true,
        committed: true,
        shouldCommit,
        committedWeightKg,
      };
    }

    return {
      status: committed ? 'committed' : 'stabilizing',
      weightKg,
      anchorWeightKg,
      elapsedMs,
      progress: committed ? 1 : progress,
      isStable: committed,
      committed,
      shouldCommit: false,
      committedWeightKg,
    };
  }

  function getSnapshot() {
    return {
      weightKg: lastWeightKg,
      anchorWeightKg,
      committed,
      committedWeightKg,
    };
  }

  return { update, reset, getSnapshot };
}

export function detectScaleCapabilities(): ScaleCapabilities {
  if (typeof navigator === 'undefined') {
    return { serial: false, hid: false, usb: false, anyHardwareApi: false };
  }
  const nav = navigator as unknown as Record<string, unknown>;
  const serial = Boolean(nav.serial && typeof nav.serial === 'object');
  const hid = Boolean(nav.hid && typeof nav.hid === 'object');
  const usb = Boolean(nav.usb && typeof nav.usb === 'object');
  return {
    serial,
    hid,
    usb,
    anyHardwareApi: serial || hid || usb,
  };
}

// Tipagem mínima para APIs W3C de hardware (evita dependência externa de @types)
interface MinimalSerialPort {
  open: (options: { baudRate: number; dataBits?: number; stopBits?: number; parity?: string }) => Promise<void>;
  close: () => Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  getInfo?: () => { usbVendorId?: number; usbProductId?: number };
}

interface MinimalHidDevice {
  opened: boolean;
  productName?: string;
  open: () => Promise<void>;
  close: () => Promise<void>;
  addEventListener: (event: 'inputreport', handler: (ev: { data: DataView }) => void) => void;
  removeEventListener: (event: 'inputreport', handler: (ev: { data: DataView }) => void) => void;
}

interface MinimalUsbDevice {
  opened: boolean;
  productName?: string;
  configuration: {
    interfaces: Array<{
      interfaceNumber: number;
      alternates: Array<{
        endpoints: Array<{ endpointNumber: number; direction: 'in' | 'out'; type: string }>;
      }>;
    }>;
  } | null;
  open: () => Promise<void>;
  close: () => Promise<void>;
  selectConfiguration: (configurationValue: number) => Promise<void>;
  claimInterface: (interfaceNumber: number) => Promise<void>;
  releaseInterface: (interfaceNumber: number) => Promise<void>;
  transferIn: (endpointNumber: number, length: number) => Promise<{ data?: DataView; status: string }>;
}

export async function connectSerialScale(callbacks: {
  baudRate?: number;
  onReading: (reading: ParsedScaleReading) => void;
  onError: (message: string) => void;
}): Promise<ScaleConnectionHandle> {
  const nav = navigator as unknown as {
    serial?: { requestPort: () => Promise<MinimalSerialPort> };
  };
  if (!nav?.serial) {
    throw new Error(
      'Este navegador não suporta Web Serial API. Use Chrome/Edge no desktop ou lance o peso manualmente.',
    );
  }

  let port: MinimalSerialPort;
  try {
    port = await nav.serial.requestPort();
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'NotFoundError') {
      throw new Error('Nenhuma balança Serial selecionada. Você pode lançar o peso manualmente.');
    }
    throw new Error('Permissão Serial negada ou falha ao localizar a porta. Use o lançamento manual.');
  }

  const baudRate = callbacks.baudRate ?? 9600;
  try {
    await port.open({ baudRate, dataBits: 8, stopBits: 1, parity: 'none' });
  } catch {
    throw new Error(
      `Não foi possível abrir a porta Serial (${baudRate} bps). Verifique se outro programa está usando a balança ou lance o peso manualmente.`,
    );
  }

  let stopped = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const decoder = new TextDecoder();
  let buffer = '';

  const startReadLoop = async () => {
    try {
      while (!stopped && port.readable) {
        reader = port.readable.getReader();
        try {
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            buffer += decoder.decode(value, { stream: true });
            const parts = buffer.split(/[\r\n\u0003]+/);
            buffer = parts.pop() || '';
            for (const part of parts) {
              const parsed = parseScaleFrame(part);
              if (parsed) callbacks.onReading(parsed);
            }
            if (buffer.length > 128) {
              buffer = buffer.slice(-64);
            }
          }
        } finally {
          reader.releaseLock();
          reader = null;
        }
      }
    } catch {
      if (!stopped) {
        callbacks.onError(
          'Comunicação com a balança Serial foi interrompida. Lance o peso manualmente ou reconecte.',
        );
      }
    }
  };

  void startReadLoop();

  const info = port.getInfo?.();
  const label = info?.usbVendorId
    ? `Serial USB (VID ${info.usbVendorId.toString(16).toUpperCase()} · ${baudRate} bps)`
    : `Serial RS-232 (${baudRate} bps)`;

  return {
    transport: 'serial',
    label,
    disconnect: async () => {
      stopped = true;
      try {
        await reader?.cancel();
      } catch {
        // ignore cancel errors
      }
      try {
        await port.close();
      } catch {
        // ignore close errors
      }
    },
  };
}

export async function connectUsbScale(callbacks: {
  onReading: (reading: ParsedScaleReading) => void;
  onError: (message: string) => void;
}): Promise<ScaleConnectionHandle> {
  const nav = navigator as unknown as {
    hid?: { requestDevice: (opts: { filters: Array<{ usagePage?: number }> }) => Promise<MinimalHidDevice[]> };
    usb?: { requestDevice: (opts: { filters: Array<Record<string, unknown>> }) => Promise<MinimalUsbDevice> };
  };

  // 1. Preferência: WebHID (padrão oficial USB HID POS Scale Usage Page 0x8D)
  if (nav?.hid) {
    let devices: MinimalHidDevice[];
    try {
      devices = await nav.hid.requestDevice({ filters: [{ usagePage: 0x8d }] });
      if (!devices || devices.length === 0) {
        // Permite tentar seleção genérica para balanças USB HID sem usagePage declarado
        devices = await nav.hid.requestDevice({ filters: [] });
      }
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotFoundError') {
        throw new Error('Nenhuma balança USB selecionada. Use o lançamento manual.');
      }
      throw new Error('Não foi possível acessar dispositivos USB HID. Use o lançamento manual.');
    }

    const device = devices?.[0];
    if (!device) {
      throw new Error('Nenhuma balança USB selecionada. Use o lançamento manual.');
    }

    try {
      if (!device.opened) {
        await device.open();
      }
    } catch {
      throw new Error('Falha ao abrir a balança USB HID. Verifique o cabo ou lance o peso manualmente.');
    }

    const decoder = new TextDecoder();
    const onInputReport = (ev: { data: DataView }) => {
      const bytes = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
      const hidReading = parseHidScaleReport(bytes);
      if (hidReading) {
        callbacks.onReading(hidReading);
        return;
      }
      // Fallback caso o dispositivo USB envie texto ASCII no relatório
      const textReading = parseScaleFrame(decoder.decode(bytes));
      if (textReading) {
        callbacks.onReading(textReading);
      }
    };

    device.addEventListener('inputreport', onInputReport);

    return {
      transport: 'usb',
      label: device.productName ? `USB HID · ${device.productName}` : 'Balança USB HID',
      disconnect: async () => {
        device.removeEventListener('inputreport', onInputReport);
        try {
          await device.close();
        } catch {
          // ignore close errors
        }
      },
    };
  }

  // 2. Fallback: WebUSB direto
  if (nav?.usb) {
    let device: MinimalUsbDevice;
    try {
      device = await nav.usb.requestDevice({ filters: [] });
    } catch {
      throw new Error('Nenhuma balança WebUSB selecionada. Você pode lançar o peso manualmente.');
    }

    let claimedInterface: number | null = null;
    try {
      if (!device.opened) await device.open();
      if (!device.configuration) await device.selectConfiguration(1);
      const iface = device.configuration?.interfaces[0];
      if (!iface) throw new Error('Interface USB não encontrada.');
      claimedInterface = iface.interfaceNumber;
      await device.claimInterface(claimedInterface);
    } catch {
      throw new Error(
        'Não foi possível reivindicar a balança WebUSB. Se ela usar driver virtual COM, conecte pelo botão Serial ou lance o peso manualmente.',
      );
    }

    const inEndpoint =
      device.configuration?.interfaces
        .find((i) => i.interfaceNumber === claimedInterface)
        ?.alternates[0]?.endpoints.find((e) => e.direction === 'in')?.endpointNumber ?? 1;

    let stopped = false;
    const decoder = new TextDecoder();

    const pollLoop = async () => {
      try {
        while (!stopped) {
          const result = await device.transferIn(inEndpoint, 64);
          if (stopped || !result.data) continue;
          const bytes = new Uint8Array(
            result.data.buffer,
            result.data.byteOffset,
            result.data.byteLength,
          );
          const hidReading = parseHidScaleReport(bytes);
          if (hidReading) {
            callbacks.onReading(hidReading);
          } else {
            const textReading = parseScaleFrame(decoder.decode(bytes));
            if (textReading) callbacks.onReading(textReading);
          }
        }
      } catch {
        if (!stopped) {
          callbacks.onError(
            'Falha de leitura na balança USB. O modo manual foi ativado para continuar a venda.',
          );
        }
      }
    };

    void pollLoop();

    return {
      transport: 'usb',
      label: device.productName ? `WebUSB · ${device.productName}` : 'Balança WebUSB',
      disconnect: async () => {
        stopped = true;
        try {
          if (claimedInterface !== null) {
            await device.releaseInterface(claimedInterface);
          }
          await device.close();
        } catch {
          // ignore close errors
        }
      },
    };
  }

  throw new Error(
    'Este navegador não suporta leitura direta USB/Serial. Use Chrome/Edge no desktop ou lance o peso manualmente.',
  );
}
