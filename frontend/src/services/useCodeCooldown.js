import { useEffect, useState } from 'react';

export default function useCodeCooldown() {
  const [deadline, setDeadline] = useState(0);
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    if (!deadline) return;
    const timer = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setSeconds(remaining);
      if (!remaining) window.clearInterval(timer);
    }, 250);
    return () => window.clearInterval(timer);
  }, [deadline]);

  function startCooldown(value) {
    if (!Number.isInteger(value) || value < 1) return;
    setSeconds(value);
    setDeadline(Date.now() + value * 1000);
  }

  const label = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  return { coolingDown: seconds > 0, label, startCooldown };
}
