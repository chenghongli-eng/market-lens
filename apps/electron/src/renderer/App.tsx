import React from 'react';
import { AppShell } from '@marketlens/ui';
import { marketlensClient } from './marketlensClient';

export default function App() {
  return <AppShell client={marketlensClient} />;
}
