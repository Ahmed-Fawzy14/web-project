import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import '@fontsource-variable/plus-jakarta-sans';
import 'bootstrap/dist/css/bootstrap.min.css';
import './styles/theme.css';
import App from './App';
import { backendEnabled } from './store/mode';
import { refreshWorkspace } from './store/backend-api';

const root = createRoot(document.getElementById('root'));
const render = () => root.render(
  <StrictMode>
    <HashRouter>
      <App />
    </HashRouter>
  </StrictMode>,
);

if (backendEnabled) {
  refreshWorkspace().then(render);
  setInterval(refreshWorkspace, 5000);
} else {
  render();
}
