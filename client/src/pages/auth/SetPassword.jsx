import React, { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '../../components/ui/Button';
import { PasswordInput } from '../../components/ui/PasswordInput';
import { Alert } from '../../components/ui/Alert';
import authService from '../../services/authService';
import { validarPassword } from '../../utils/politicaPassword';
import './auth.css';
import logoImg from '/logo.png';
import { AuthShell, AuthLogo } from '../../components/shared/AuthShell';

export const SetPassword = () => {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token');
  const navigate = useNavigate();

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (!token) {
      setError('Token inválido o no proporcionado.');
      return;
    }

    const errorPassword = validarPassword(password);
    if (errorPassword) {
      setError(errorPassword);
      return;
    }

    if (password !== confirmPassword) {
      setError('Las contraseñas no coinciden.');
      return;
    }

    setLoading(true);
    try {
      await authService.setPassword(token, password);
      setSuccess(true);
      setTimeout(() => navigate('/login'), 3000);
    } catch (err) {
      setError(err.response?.data?.message || err.response?.data?.mensaje || 'Error al configurar la contraseña.');
    } finally {
      setLoading(false);
    }
  };

  if (success) {
    return (
      <AuthShell>
        <div className="auth-form-box text-center">
          <AuthLogo src={logoImg} />
          <Alert variant="success" title="¡Contraseña configurada!">
            Su contraseña ha sido configurada exitosamente. Será redirigido al inicio de sesión.
          </Alert>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell shakeKey={error}>
      <div className="auth-form-box">
        <AuthLogo src={logoImg} />
        <h1 className="auth-title text-center">Configurar Contraseña</h1>
        <p className="auth-subtitle text-center">Ingrese una nueva contraseña para su cuenta</p>

        {error && <Alert variant="error">{error}</Alert>}

        <form onSubmit={handleSubmit} className="auth-form">
          <PasswordInput
            label="Nueva Contraseña"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <PasswordInput
            label="Confirmar Contraseña"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
          />

          <Button type="submit" className="w-full" size="lg" isLoading={loading}>
            Guardar Contraseña
          </Button>
        </form>
      </div>
    </AuthShell>
  );
};
