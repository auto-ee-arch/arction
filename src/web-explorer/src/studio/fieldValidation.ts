/**
 * Schema-driven field hints, pre-submit validation guards, and real-time
 * channel-name normalization preview (UX04 & UX07).
 */
import type { Data } from './model';

export interface FieldHint {
  unit?: string;
  precision?: string;
  example?: string;
  defaultValue?: string;
  inheritedSource?: string;
  description?: string;
}

export interface FieldValidationResult {
  valid: boolean;
  error?: string;
  normalizedPreview?: string;
  parsedValue?: unknown;
}

const CHANNEL_NAME_RE = /^[a-z][a-z0-9_]*$/;

export function normalizeChannelName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return 'ch_1';
  return /^[a-z]/.test(cleaned) ? cleaned : `ch_${cleaned}`;
}

export function describeFieldHint(
  schema: Data,
  name: string,
  schemaVersion = '1.2',
): FieldHint {
  const hint: FieldHint = {};
  if (typeof schema?.description === 'string' && schema.description.trim()) {
    hint.description = schema.description.trim();
  }
  if (schema?.default !== undefined && schema.default !== null) {
    hint.defaultValue = String(schema.default);
  }
  if (name === 'bitrate_kbps' || name === 'data_bitrate_kbps') {
    hint.unit = 'kbps';
    hint.precision = schemaVersion === '1.2' ? 'integer only (Schema 1.2)' : 'integer bps/kbps';
    hint.example = name === 'data_bitrate_kbps' ? '2000 (CAN FD)' : '500 (CAN), 19 or 20 (LIN)';
  } else if (name.endsWith('_ms') || name === 'cycle_time_ms' || name === 'period_ms') {
    hint.unit = 'ms';
    hint.precision = 'float >= 0';
    hint.example = '10, 20, 50';
  } else if (name.endsWith('_a') || name === 'max_current_a' || name === 'rated_current_a') {
    hint.unit = 'A';
    hint.precision = 'float >= 0';
    hint.example = '2.5, 20';
  } else if (name.endsWith('_v') || name === 'supply_voltage_v' || name === 'nominal_voltage_v') {
    hint.unit = 'V';
    hint.precision = 'float > 0';
    hint.example = '12.0, 48.0';
  } else if (name === 'can_id') {
    hint.unit = 'hex/dec';
    hint.example = '0x120';
  } else if (name === 'ip_address' || name === 'multicast_ip') {
    hint.example = name === 'multicast_ip' ? '239.0.1.10' : '10.0.10.21';
  } else if (name === 'channel' || name === 'hardware_channels') {
    hint.example = 'ai_temp_01, pwm_fan_1';
  } else if (name === 'partition') {
    hint.example = 'part_asil_d, part_qm';
  } else if (name === 'ffi_evidence') {
    hint.example = 'MPU region isolation report #42';
  } else if (name === 'asil' || name === 'asil_capability' || name === 'partition_asil') {
    hint.inheritedSource = 'ISO 26262 safety allocation';
    hint.example = 'QM, ASIL_A, ASIL_B, ASIL_C, ASIL_D';
  } else if (schema?.type === 'integer') {
    hint.precision = 'integer';
  } else if (schema?.type === 'number') {
    hint.precision = 'number';
  }
  return hint;
}

export function validateFieldInput(
  name: string,
  raw: string,
  schema: Data,
  options: {
    required?: boolean;
    schemaVersion?: string;
    isChannelName?: boolean;
  } = {},
): FieldValidationResult {
  const { required = false, schemaVersion = '1.2', isChannelName = false } = options;
  const trimmed = raw.trim();

  if (trimmed === '') {
    if (required) {
      return { valid: false, error: 'This field is required.' };
    }
    return { valid: true, parsedValue: undefined };
  }

  // UX07-AC2: Explicitly reject fractional bitrates (e.g. 19.2 kbps LIN) in Schema 1.2 without rounding!
  if ((name === 'bitrate_kbps' || name === 'data_bitrate_kbps') && schemaVersion === '1.2') {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) {
      return { valid: false, error: 'Enter a positive integer bitrate in kbps.' };
    }
    if (!Number.isInteger(num) || trimmed.includes('.')) {
      return {
        valid: false,
        error:
          `Schema 1.2 stores ${name} as a whole integer (kbps). Fractional rate "${trimmed} kbps" ` +
          'cannot be silently rounded; enter an integer kbps value (e.g. 19 or 20) until Schema 1.3 adds bitrate_bps.',
      };
    }
    return { valid: true, parsedValue: num };
  }

  // UX07-AC3: Real-time channel naming validation with live normalized preview
  if (isChannelName || name === 'channel') {
    if (!CHANNEL_NAME_RE.test(trimmed)) {
      const normalized = normalizeChannelName(trimmed);
      return {
        valid: false,
        error: `Hardware channel name must be lowercase alphanumeric/underscore starting with a letter.`,
        normalizedPreview: normalized,
      };
    }
    return { valid: true, parsedValue: trimmed };
  }

  if (name === 'can_id') {
    if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(trimmed)) {
      return { valid: false, error: 'Enter a hexadecimal (0x120) or decimal CAN ID.' };
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0x1fffffff) {
      return { valid: false, error: 'CAN ID must be between 0x0 and 0x1FFFFFFF.' };
    }
    return { valid: true, parsedValue: parsed };
  }

  if (schema?.type === 'integer' || schema?.type === 'number') {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      return { valid: false, error: 'Enter a valid number.' };
    }
    if (schema.type === 'integer' && (!Number.isInteger(num) || trimmed.includes('.'))) {
      return {
        valid: false,
        error: `Expected a whole integer value; "${trimmed}" will not be rounded automatically.`,
      };
    }
    if (typeof schema.minimum === 'number' && num < schema.minimum) {
      return { valid: false, error: `Value must be >= ${schema.minimum}.` };
    }
    if (typeof schema.exclusiveMinimum === 'number' && num <= schema.exclusiveMinimum) {
      return { valid: false, error: `Value must be > ${schema.exclusiveMinimum}.` };
    }
    if (typeof schema.maximum === 'number' && num > schema.maximum) {
      return { valid: false, error: `Value must be <= ${schema.maximum}.` };
    }
    return { valid: true, parsedValue: num };
  }

  if (Array.isArray(schema?.enum) && !schema.enum.map(String).includes(trimmed)) {
    return {
      valid: false,
      error: `Must be one of: ${schema.enum.join(', ')}.`,
    };
  }

  if (typeof schema?.pattern === 'string') {
    try {
      const re = new RegExp(schema.pattern);
      if (!re.test(trimmed)) {
        return { valid: false, error: `Value does not match required format (${schema.pattern}).` };
      }
    } catch {
      // Ignore malformed regex from schema
    }
  }

  return { valid: true, parsedValue: raw };
}
