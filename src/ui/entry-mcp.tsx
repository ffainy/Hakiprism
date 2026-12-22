import { render } from 'preact';
import { PrismApp } from './App';
import { createMcpTransport } from './transport-mcp';

const root = document.getElementById('root');
if (root) {
  const transport = createMcpTransport();
  render(<PrismApp transport={transport} />, root);
}
