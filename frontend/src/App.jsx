import { useEffect } from 'react';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import DriverPortal from './pages/DriverPortal';

const isOfficialHost = (hostname) => {
  const host = (hostname || '').toLowerCase();
  return (
    host === 'tchapotchapo.com' ||
    host === 'www.tchapotchapo.com' ||
    host === 'tchapotchapo.store' ||
    host === 'www.tchapotchapo.store' ||
    host.endsWith('.onrender.com') ||
    host === 'localhost' ||
    host === '127.0.0.1'
  );
};

/** Redirects legacy/non-portal routes back to the live backend-served official pages. */
function RedirectToOfficial({ targetPath = '/' }) {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const { hostname, pathname } = window.location;
    if (isOfficialHost(hostname)) {
      if (pathname !== targetPath) {
        window.location.replace(targetPath);
      }
    } else {
      window.location.replace(`https://tchapotchapo.com${targetPath}`);
    }
  }, [targetPath]);

  return null;
}

function App() {
  if (typeof window !== 'undefined' && window.location.hostname.toLowerCase().endsWith('.vercel.app')) {
    window.location.replace('https://tchapotchapo.com' + window.location.pathname + window.location.search + window.location.hash);
    return null;
  }

  return (
    <BrowserRouter>
      <Routes>
        <Route path="/drivers" element={<DriverPortal />} />
        <Route path="/drivers/*" element={<DriverPortal />} />
        <Route path="/driver" element={<DriverPortal />} />
        <Route path="/driver/*" element={<DriverPortal />} />
        <Route path="/entregador" element={<DriverPortal />} />
        <Route path="/entregador/*" element={<DriverPortal />} />
        <Route path="/entregadores" element={<DriverPortal />} />
        <Route path="/entregadores/*" element={<DriverPortal />} />
        <Route path="/motorista" element={<DriverPortal />} />
        <Route path="/motorista/*" element={<DriverPortal />} />
        <Route path="/motoristas" element={<DriverPortal />} />
        <Route path="/motoristas/*" element={<DriverPortal />} />
        <Route path="/admin" element={<RedirectToOfficial targetPath="/admin" />} />
        <Route path="/admin/*" element={<RedirectToOfficial targetPath="/admin" />} />
        <Route path="*" element={<RedirectToOfficial targetPath="/" />} />
      </Routes>
    </BrowserRouter>
  );
}

export default App;
