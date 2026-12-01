import { describe, expect, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { PlazaKeyModeSelector, type PlazaKeyMode } from './plaza-key-mode-selector';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

describe('PlazaKeyModeSelector', () => {
  test('switches between workspace shared key and personal BYO key with reuse indicators', async () => {
    let mode: PlazaKeyMode = 'shared';
    const currentMode = (): PlazaKeyMode => mode;
    let sharedKey = '';
    let byoKey = '';
    let replaceShared = false;
    let renderer!: ReactTestRenderer;

    const mount = async () => {
      await act(() => {
        renderer = create(
          React.createElement(PlazaKeyModeSelector, {
            plazaGroup: 'aliyun-bailian',
            mode: currentMode(),
            onModeChange: (next) => {
              mode = next;
            },
            sharedConfigured: true,
            canManageShared: true,
            sharedKeyValue: sharedKey,
            onSharedKeyValueChange: (val) => {
              sharedKey = val;
            },
            replaceShared,
            onReplaceSharedChange: (next) => {
              replaceShared = next;
            },
            hasPersonalKey: true,
            byoKeyValue: byoKey,
            onByoKeyValueChange: (val) => {
              byoKey = val;
            },
          }),
        );
      });
    };

    await mount();
    // Configured shared key hides the password input until "Replace shared key" is clicked.
    expect(renderer.root.findAllByType('input')).toHaveLength(0);

    const byoRadio = renderer.root
      .findAllByType('button')
      .find((b) => b.props['data-plaza-mode'] === 'byo');
    expect(byoRadio).toBeDefined();
    await act(() => {
      byoRadio!.props.onClick();
    });
    expect(currentMode()).toBe('byo');

    await mount();
    const inputs = renderer.root.findAllByType('input');
    expect(inputs).toHaveLength(1);
    await act(() => {
      inputs[0]!.props.onChange({ target: { value: 'sk-byo-synthetic' } });
    });
    expect(byoKey).toBe('sk-byo-synthetic');
  });
});
