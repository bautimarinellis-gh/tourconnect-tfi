import api from './api';

const authService = {
  // sitioWeb: campo trampa contra bots (ver CampoTrampa). Solo viaja si alguien lo llenó.
  login: async (email, password, sitioWeb = '') => {
    const response = await api.post('/auth/login', { email, password, ...(sitioWeb && { sitio_web: sitioWeb }) });
    return response.data;
  },
  logout: async () => {
    const response = await api.post('/auth/logout');
    return response.data;
  },
  setPassword: async (token, password) => {
    const response = await api.post('/auth/set-password', { invite_token: token, password });
    return response.data;
  },
  forgotPassword: async (email, sitioWeb = '') => {
    const response = await api.post('/auth/forgot-password', { email, ...(sitioWeb && { sitio_web: sitioWeb }) });
    return response.data;
  },
  verifyResetCode: async (email, codigo) => {
    const response = await api.post('/auth/verify-reset-code', { email, codigo });
    return response.data;
  },
  resetPassword: async (token, password) => {
    const response = await api.post('/auth/reset-password', { token, password });
    return response.data;
  },
  getMe: async () => {
    const response = await api.get('/auth/me');
    return response.data;
  },
  changePassword: async (passwordActual, passwordNueva) => {
    const response = await api.put('/auth/change-password', {
      password_actual: passwordActual,
      password_nueva: passwordNueva,
    });
    return response.data;
  }
};

export default authService;
