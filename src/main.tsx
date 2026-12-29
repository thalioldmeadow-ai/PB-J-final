import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { startWidgetSync } from './widgets/service';

// Home Screen widgets exist only in the iOS app; in a browser this does nothing.
startWidgetSync();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
