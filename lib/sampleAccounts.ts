// Role cards are informational, not authentication credentials.
export const SAMPLE_ACCOUNTS = [
  { role: 'citizen', name: 'Citizen', description: 'Register or sign in with your own account.' },
  { role: 'authority', name: 'Municipal Authority', description: 'Use an administrator-provisioned account.' },
  { role: 'admin', name: 'Administrator', description: 'Use your approved administrator account.' },
] as const;
