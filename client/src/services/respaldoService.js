import api from './api';

const respaldoService = {
  listar: () => api.get('/admin/respaldos').then((r) => r.data?.data ?? { respaldos: [], estado: {} }),
  crear: () => api.post('/admin/respaldos').then((r) => r.data?.data),
  restaurar: (nombre, confirmacion) =>
    api.post(`/admin/respaldos/${encodeURIComponent(nombre)}/restaurar`, { confirmacion }).then((r) => r.data?.data),

  /** Baja el archivo (cifrado) y dispara la descarga en el navegador. */
  descargar: async (nombre) => {
    const r = await api.get(`/admin/respaldos/${encodeURIComponent(nombre)}/descargar`, { responseType: 'blob' });
    const url = URL.createObjectURL(r.data);
    const enlace = document.createElement('a');
    enlace.href = url;
    enlace.download = nombre;
    document.body.appendChild(enlace);
    enlace.click();
    enlace.remove();
    URL.revokeObjectURL(url);
  },
};

export default respaldoService;
