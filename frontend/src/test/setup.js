/**
 * Test environment for the frontend suite.
 *
 * Unmounts between tests: Testing Library renders into a shared document, so a
 * tree left mounted is still queryable from the next test and turns a real
 * failure into a false pass.
 */

import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

// jsdom implements neither, and both are read by components under test.
if (!window.matchMedia) {
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

/**
 * No real websocket, anywhere in the suite.
 *
 * Screens subscribe to live events now (stock corrections, indent conversions),
 * and `socketService` opens a connection the first time one does. Under jsdom
 * that meant every test rendering such a screen started a socket.io client
 * polling localhost:5000 and retrying for the life of the run — network traffic
 * and timers no test asked for, and a source of open handles at exit.
 *
 * `socket.io-client` is stubbed rather than `socketService`, so the service's
 * own logic — subscribe, unsubscribe, throttle — is the real thing under test
 * and only the transport is fake. `emit` lets a test drive a server event:
 *
 *   const { io } = await import('socket.io-client');
 *   io().emit('indent:converted', { orderId: 'BO-1' });
 */
vi.mock('socket.io-client', () => {
  const handlers = new Map();
  const socket = {
    on: (event, fn) => { (handlers.get(event) || handlers.set(event, new Set()).get(event)).add(fn); return socket; },
    off: (event, fn) => { handlers.get(event)?.delete(fn); return socket; },
    emit: (event, ...args) => { for (const fn of handlers.get(event) || []) fn(...args); return socket; },
    disconnect: () => socket,
    connect: () => socket,
    auth: {},
  };
  return { io: () => socket, default: { io: () => socket } };
});
