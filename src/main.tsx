import { createRoot } from 'react-dom/client';
import { PwaUpdatePrompt } from './components/PwaUpdatePrompt.tsx';
import Entrance, { firstScreen } from './Entrance.tsx';
import { classifyError } from './lib/errorHandling.ts';
import './index.css';

window.addEventListener('unhandledrejection', (event) => {
  const classified = classifyError(event.reason);
  console.error('CampoPet Unhandled Rejection:', {
    category: classified.category,
    safeCode: classified.safeCode,
  });
});

void firstScreen.then(() => {
  createRoot(document.getElementById('root')!).render(
    <>
      <Entrance />
      <PwaUpdatePrompt />
    </>,
  );
});
