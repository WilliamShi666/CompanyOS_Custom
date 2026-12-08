/**
 * The two sheets on OpenTUI's headless renderer: what they draw, and which
 * key calls which action.
 */

import { describe, expect, mock, test } from 'bun:test';

import { testRender } from '@opentui/react/test-utils';
import { act } from 'react';

import { ComputerOfferSheet, ComputerStatusSheet } from './computer-sheet.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function press(setup: Awaited<ReturnType<typeof testRender>>, raw: string) {
  await act(async () => {
    await setup.mockInput.pressKeys([raw as never]);
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
}

describe('ComputerOfferSheet', () => {
  test('draws the title, the one line and both actions', async () => {
    const setup = await testRender(
      <ComputerOfferSheet width={96} onConnect={() => {}} onNotNow={() => {}} onDismiss={() => {}} />,
      {
        width: 100,
        height: 6,
      },
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain('Connect this computer');
    expect(frame).toContain(
      'Your private sessions open its files, its clipboard and its localhost, as if they ran here.',
    );
    expect(frame).toContain('Enter connect');
    expect(frame).toContain('Esc not now');
    setup.renderer.destroy();
  });

  test('wraps the line in a narrow window instead of cutting it', async () => {
    const setup = await testRender(
      <ComputerOfferSheet width={40} onConnect={() => {}} onNotNow={() => {}} onDismiss={() => {}} />,
      {
        width: 44,
        height: 8,
      },
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame().replace(/[│\s]+/g, ' ');
    expect(frame).toContain('as if they ran here.');
    setup.renderer.destroy();
  });

  test('Enter connects; Esc is "Not now"', async () => {
    const connect = mock(() => {});
    const notNow = mock(() => {});
    const setup = await testRender(
      <ComputerOfferSheet width={96} onConnect={connect} onNotNow={notNow} onDismiss={() => {}} />,
      {
        width: 100,
        height: 6,
      },
    );
    await press(setup, '\x1b');
    expect(notNow).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();
    await press(setup, '\r');
    expect(connect).toHaveBeenCalledTimes(1);
    setup.renderer.destroy();
  });
});

describe('ComputerOfferSheet while typing', () => {
  test('a typed character dismisses the offer for the prompt and never connects', async () => {
    const connect = mock(() => {});
    const dismiss = mock(() => {});
    const setup = await testRender(
      <ComputerOfferSheet width={96} onConnect={connect} onNotNow={() => {}} onDismiss={dismiss} />,
      { width: 100, height: 6 },
    );
    await press(setup, 'h');
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();
    setup.renderer.destroy();
  });
});

describe('ComputerOfferSheet over a draft', () => {
  test('Enter over a typed prompt sends the prompt: the offer steps aside and never connects', async () => {
    const connect = mock(() => {});
    const dismiss = mock(() => {});
    const setup = await testRender(
      <ComputerOfferSheet width={96} onConnect={connect} onNotNow={() => {}} onDismiss={dismiss} promptEmpty={false} />,
      { width: 100, height: 6 },
    );
    await press(setup, '\r');
    expect(connect).not.toHaveBeenCalled();
    expect(dismiss).toHaveBeenCalledTimes(1);
    setup.renderer.destroy();
  });
});

describe('ComputerStatusSheet', () => {
  const lines = [
    { label: 'this computer', value: 'Not connected' },
    { label: 'host', value: 'https://api.example.test' },
    { label: 'this session', value: '—' },
  ];

  test('not connected: the rows, and Enter connects', async () => {
    const connect = mock(() => {});
    const close = mock(() => {});
    const setup = await testRender(
      <ComputerStatusSheet
        width={80}
        lines={lines}
        canConnect
        onConnect={connect}
        onClose={close}
      />,
      { width: 84, height: 8 },
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain('Computer');
    expect(frame).toContain('Not connected');
    expect(frame).toContain('Enter connect · Esc close');
    await press(setup, '\r');
    expect(connect).toHaveBeenCalledTimes(1);
    await press(setup, '\x1b');
    expect(close).toHaveBeenCalledTimes(1);
    setup.renderer.destroy();
  });

  test('connected: Enter only closes, nothing pairs again', async () => {
    const connect = mock(() => {});
    const close = mock(() => {});
    const setup = await testRender(
      <ComputerStatusSheet
        width={80}
        lines={lines}
        canConnect={false}
        onConnect={connect}
        onClose={close}
      />,
      { width: 84, height: 8 },
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain('Esc close');
    expect(setup.captureCharFrame()).not.toContain('Enter connect');
    await press(setup, '\r');
    expect(connect).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    setup.renderer.destroy();
  });
});
