import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { classifyError } from './lib/errorHandling.ts';
import './index.css';

window.addEventListener('unhandledrejection', (event) => {
  const classified = classifyError(event.reason);
  console.error('CampoPet Unhandled Rejection:', {
    category: classified.category,
    safeCode: classified.safeCode,
  });
});

createRoot(document.getElementById('root')!).render(<App />);
