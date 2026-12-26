import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// React Testing Library does not auto-register cleanup without globals in
// every version; do it explicitly so each test starts from a clean DOM.
afterEach(() => {
  cleanup();
});
