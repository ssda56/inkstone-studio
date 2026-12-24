import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { installGlobalDiagnosticHandlers } from '@/platform/diagnostics';
import { App } from './App';
import './theme/tokens.css';
import './theme/typography.css';
import './theme/mobile.css';

installGlobalDiagnosticHandlers();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
