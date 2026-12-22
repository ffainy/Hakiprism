import { render } from 'preact';
import { PrismApp } from './App';
import { createSidecarTransport } from './transport-sidecar';

const root = document.getElementById('root');
if (root) {
  const transport = createSidecarTransport();
  render(<PrismApp transport={transport} />, root);
}
