import fs from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HashRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { clearDataCache, fetchManifest } from '../lib/dataLoader';
import { clearLayoutCache } from '../lib/elkLayout';

const DATA_ROOT = path.resolve(__dirname, './fixtures');

function readJsonText(relPath: string): string {
  return fs.readFileSync(path.join(DATA_ROOT, relPath), 'utf-8');
}

function setupDomMocks() {
  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', MockResizeObserver);

  if (typeof window.HTMLElement !== 'undefined') {
    Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      value: 1024,
    });
    Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      value: 768,
    });
    window.HTMLElement.prototype.getBoundingClientRect = () =>
      ({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        bottom: 768,
        right: 1024,
        width: 1024,
        height: 768,
        toJSON: () => ({}),
      }) as DOMRect;
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
  }

  if (typeof window.SVGElement !== 'undefined') {
    window.SVGElement.prototype.getBoundingClientRect = () =>
      ({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        bottom: 768,
        right: 1024,
        width: 1024,
        height: 768,
        toJSON: () => ({}),
      }) as DOMRect;
  }

  if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
    vi.stubGlobal(
      'DOMMatrixReadOnly',
      class {
        m11 = 1;
        m22 = 1;
        m41 = 0;
        m42 = 0;
      },
    );
  }
}

function installFetchMock() {
  const manifestText = readJsonText('manifest.json');
  const baseEvText = readJsonText('auto_headlight_poc/main/base_ev.json');
  const flagshipEvText = readJsonText('auto_headlight_poc/main/flagship_ev.json');

  const files: Record<string, string> = {
    'manifest.json': manifestText,
    'auto_headlight_poc/main/base_ev.json': baseEvText,
    'auto_headlight_poc/main/flagship_ev.json': flagshipEvText,
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const rawUrl = typeof input === 'string' ? input : input.toString();
    const marker = '/data/';
    const idx = rawUrl.indexOf(marker);
    const rel = idx >= 0 ? rawUrl.slice(idx + marker.length) : rawUrl.replace(/^\/+/, '');
    const body = files[rel];
    if (!body) {
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('App full SPA rendering & interaction (auto_headlight_poc)', () => {
  beforeAll(() => {
    setupDomMocks();
  });

  beforeEach(() => {
    clearDataCache();
    clearLayoutCache();
    window.location.hash = '#/';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads default flagship_ev, switches all 4 viewpoints, searches via Ctrl+K, and activates Diff Mode', async () => {
    installFetchMock();

    render(
      <HashRouter>
        <App />
      </HashRouter>,
    );

    // 1. Default flagship_ev loads on Functional viewpoint
    await waitFor(() => {
      expect(screen.getByText('Functional Chains (2)')).toBeInTheDocument();
    });

    const variantSelect = screen.getByLabelText('Variant') as HTMLSelectElement;
    expect(variantSelect.value).toBe('flagship_ev');
    expect(screen.getByText('0 Errors / 0 Warnings')).toBeInTheDocument();
    expect(screen.getByText('AutoHeadlightControl')).toBeInTheDocument();

    // 2. Switch across all 4 viewpoints
    fireEvent.click(screen.getByRole('tab', { name: /Network & Signal Matrix/i }));
    await waitFor(() => {
      expect(screen.getByText('Bus Load Heatmap (3 buses)')).toBeInTheDocument();
    });
    expect(screen.getByText('Frame Bit-Layout (4)')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Physical & Connectors/i }));
    await waitFor(() => {
      expect(screen.getByText('ECU Pinout Inspector (6)')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('tab', { name: /Power & eFuse/i }));
    await waitFor(() => {
      expect(screen.getByText('eFuse Current Budget (1 domains)')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('tab', { name: /Functional/i }));
    await waitFor(() => {
      expect(screen.getByText('Functional Chains (2)')).toBeInTheDocument();
    });

    // 3. Open SearchModal with Ctrl+K and jump to AmbientLightLux
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Global Architecture Search' });
    const searchInput = within(dialog).getByPlaceholderText(
      /Search components, ECUs, signals/i,
    );
    fireEvent.change(searchInput, { target: { value: 'AmbientLightLux' } });

    const resultBtn = await within(dialog).findByRole('button', { name: /AmbientLightLux/i });
    fireEvent.click(resultBtn);

    // Modal closes, viewpoint switches to Network, and InspectorDrawer opens for the signal
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Global Architecture Search' })).toBeNull();
    });
    const networkTab = screen.getByRole('tab', { name: /Network & Signal Matrix/i });
    expect(networkTab).toHaveAttribute('aria-selected', 'true');

    const inspector = await screen.findByRole('complementary', { name: 'Entity Inspector' });
    expect(within(inspector).getByText('AmbientLightLux')).toBeInTheDocument();
    expect(within(inspector).getByText('sig:body.ambient_light_lux')).toBeInTheDocument();

    // 4. Activate Diff Mode (base_ev vs flagship_ev)
    const compareSelect = screen.getByLabelText('Compare baseline') as HTMLSelectElement;
    fireEvent.change(compareSelect, { target: { value: 'auto_headlight_poc:main:base_ev' } });

    const diffSummary = await screen.findByRole('region', {
      name: 'Variant and Release Diff Summary',
    });
    expect(within(diffSummary).getByText('+1 Added')).toBeInTheDocument();
    expect(within(diffSummary).getByText('~4 Modified')).toBeInTheDocument();
    expect(within(diffSummary).getByText('-0 Removed')).toBeInTheDocument();

    fireEvent.click(within(diffSummary).getByRole('button', { name: /Inspect Changes/i }));
    const jumpAddedBtn = await within(diffSummary).findByRole('button', {
      name: '+sig:body.matrix_zone_mask',
    });
    fireEvent.click(jumpAddedBtn);

    await waitFor(() => {
      const updatedInspector = screen.getByRole('complementary', { name: 'Entity Inspector' });
      expect(within(updatedInspector).getByText('sig:body.matrix_zone_mask')).toBeInTheDocument();
      expect(within(updatedInspector).getByText('added')).toBeInTheDocument();
    });
  });

  it('renders an empty-state message without infinite redirect when manifest has zero snapshots', async () => {
    const emptyManifest = JSON.stringify({
      schema_version: '2.0',
      generated_at: '2026-01-01T00:00:00Z',
      default_snapshot_id: null,
      datasets: [],
      snapshots: [],
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(emptyManifest, { status: 200 })),
    );

    render(
      <HashRouter>
        <App />
      </HashRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/No architecture snapshots available/i)).toBeInTheDocument();
    });
  });

  it('evicts failed fetch from dataLoader cache so a subsequent retry succeeds', async () => {
    const manifestText = readJsonText('manifest.json');
    let attempt = 0;
    const fetchMock = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return new Response(manifestText, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchManifest()).rejects.toThrow(/503/);
    const recovered = await fetchManifest();
    expect(recovered.snapshots.length).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
