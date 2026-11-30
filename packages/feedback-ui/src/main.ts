import { mountApp } from './ui/app.js';

if (typeof document !== 'undefined') {
  const root = document.getElementById('app') || document.body;
  mountApp(root);
}
