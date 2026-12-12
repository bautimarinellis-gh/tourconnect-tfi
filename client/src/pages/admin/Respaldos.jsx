import React, { useCallback, useEffect, useState } from 'react';
import {
  DatabaseBackup, Download, RotateCcw, Lock, LockOpen, CalendarClock, ShieldCheck, Archive, Plus,
} from 'lucide-react';
import { Card, CardBody } from '../../components/ui/Card';
import { Table, TableRow, TableCell } from '../../components/ui/Table';
import { Button } from '../../components/ui/Button';
import { Badge } from '../../components/ui/Badge';
import { Spinner } from '../../components/ui/Spinner';
import { Modal } from '../../components/ui/Modal';
import { Input } from '../../components/ui/Input';
import { Alert } from '../../components/ui/Alert';
import { EmptyState } from '../../components/ui/EmptyState';
import { Stagger, StaggerItem } from '../../components/motion/Stagger';
import { useToast } from '../../hooks/useToast';
import respaldoService from '../../services/respaldoService';
import '../mayorista/dashboard.css';

const CONFIRMACION = 'RESTAURAR';

const TIPOS = {
  manual: { texto: 'Manual', variante: 'info' },
  automatico: { texto: 'Automático', variante: 'success' },
  previo_restauracion: { texto: 'Previo a restaurar', variante: 'warning' },
  consola: { texto: 'Consola', variante: 'cancelada' },
};

const fechaHora = (iso) => (iso
  ? new Date(iso).toLocaleString('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })
  : '—');

/** "hace 5 minutos", "hace 3 horas", "hace 2 días". */
const haceCuanto = (iso) => {
  if (!iso) return 'Nunca';
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 1) return 'Recién';
  if (min < 60) return `Hace ${min} min`;
  const horas = Math.round(min / 60);
  if (horas < 24) return `Hace ${horas} h`;
  const dias = Math.round(horas / 24);
  return `Hace ${dias} ${dias === 1 ? 'día' : 'días'}`;
};

const tamano = (bytes) => {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

const numero = (n) => (n == null ? '—' : n.toLocaleString('es-AR'));

/** El mensaje de error del servidor, también cuando la respuesta era un archivo (blob). */
const mensajeDeError = async (err, porDefecto) => {
  const data = err?.response?.data;
  if (data instanceof Blob) {
    try { return JSON.parse(await data.text()).message || porDefecto; } catch { return porDefecto; }
  }
  return data?.message || porDefecto;
};

export const AdminRespaldos = () => {
  const toast = useToast();
  const [cargando, setCargando] = useState(true);
  const [respaldos, setRespaldos] = useState([]);
  const [estado, setEstado] = useState({});
  const [creando, setCreando] = useState(false);
  const [descargando, setDescargando] = useState(null);
  const [aRestaurar, setARestaurar] = useState(null);
  const [confirmacion, setConfirmacion] = useState('');
  const [restaurando, setRestaurando] = useState(false);
  const [errorModal, setErrorModal] = useState('');

  const cargar = useCallback(async () => {
    try {
      const data = await respaldoService.listar();
      setRespaldos(data.respaldos ?? []);
      setEstado(data.estado ?? {});
    } catch (err) {
      toast.error(await mensajeDeError(err, 'No se pudieron cargar los respaldos.'));
    } finally {
      setCargando(false);
    }
  }, [toast]);

  useEffect(() => { cargar(); }, [cargar]);

  const crear = async () => {
    setCreando(true);
    try {
      const r = await respaldoService.crear();
      toast.success(`Respaldo creado: ${numero(r.documentos)} registros${r.cifrado ? ', cifrado' : ''}.`);
      cargar();
    } catch (err) {
      toast.error(await mensajeDeError(err, 'No se pudo crear el respaldo.'));
    } finally {
      setCreando(false);
    }
  };

  const descargar = async (r) => {
    setDescargando(r.nombre);
    try {
      await respaldoService.descargar(r.nombre);
    } catch (err) {
      toast.error(await mensajeDeError(err, 'No se pudo descargar el respaldo.'));
    } finally {
      setDescargando(null);
    }
  };

  const abrirRestaurar = (r) => {
    setARestaurar(r);
    setConfirmacion('');
    setErrorModal('');
  };

  const cerrarRestaurar = () => {
    if (restaurando) return;
    setARestaurar(null);
  };

  const restaurar = async () => {
    setRestaurando(true);
    setErrorModal('');
    try {
      const r = await respaldoService.restaurar(aRestaurar.nombre, confirmacion);
      setARestaurar(null);
      toast.success(`Base restaurada al ${fechaHora(r.fecha_respaldo)}. El estado anterior quedó guardado por si hace falta volver.`, 'Restauración completa');
      cargar();
    } catch (err) {
      setErrorModal(await mensajeDeError(err, 'No se pudo restaurar el respaldo.'));
    } finally {
      setRestaurando(false);
    }
  };

  if (cargando) return <Spinner center size="lg" />;

  const tarjetas = [
    {
      etiqueta: 'Último respaldo',
      valor: haceCuanto(estado.ultimo),
      detalle: fechaHora(estado.ultimo),
      icono: <DatabaseBackup size={18} />,
    },
    {
      etiqueta: 'Respaldo automático',
      valor: estado.automatico ? 'Activo' : 'Desactivado',
      detalle: estado.automatico
        ? `Uno por día · último ${estado.ultimo_automatico ? haceCuanto(estado.ultimo_automatico).toLowerCase() : 'pendiente'}`
        : 'Se activa con BACKUP_AUTOMATICO en el servidor',
      icono: <CalendarClock size={18} />,
    },
    {
      etiqueta: 'Cifrado',
      valor: estado.cifrado ? 'AES-256-GCM' : 'Sin cifrar',
      detalle: estado.cifrado ? 'Solo el servidor puede leerlos' : 'Falta BACKUP_CLAVE en el servidor',
      icono: estado.cifrado ? <Lock size={18} /> : <LockOpen size={18} />,
    },
    {
      etiqueta: 'Retención',
      valor: `Últimos ${estado.conservar ?? 7}`,
      detalle: 'Los más viejos se eliminan solos',
      icono: <Archive size={18} />,
    },
  ];

  return (
    <div className="dashboard-page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Respaldos</h1>
          <p style={{ margin: '0.25rem 0 0', color: 'var(--color-text-soft)', fontSize: '0.875rem' }}>
            Copias de seguridad de toda la base de la plataforma.
          </p>
        </div>
        <Button onClick={crear} isLoading={creando}>
          <Plus size={16} /> Crear respaldo ahora
        </Button>
      </div>

      <Stagger className="dashboard-kpi-grid">
        {tarjetas.map((t) => (
          <StaggerItem key={t.etiqueta} className="metric-card-motion">
            <Card className="metric-card">
              <CardBody>
                <div className="dashboard-kpi-top">
                  <div>
                    <p className="metric-label">{t.etiqueta}</p>
                    <h3 className="metric-value" style={{ fontSize: '1.375rem' }}>{t.valor}</h3>
                    <p style={{ margin: '0.25rem 0 0', fontSize: '0.75rem', color: 'var(--color-text-soft)' }}>{t.detalle}</p>
                  </div>
                  <div className="metric-icon">{t.icono}</div>
                </div>
              </CardBody>
            </Card>
          </StaggerItem>
        ))}
      </Stagger>

      {estado.cifrado ? (
        <Alert variant="info" title="Los datos de los mayoristas no se exponen">
          Podés crear, descargar y restaurar respaldos, pero acá solo se ven datos generales. El archivo descargado está
          cifrado con una clave que vive en el servidor: sin ella no se puede leer.
        </Alert>
      ) : (
        <Alert variant="warning" title="Respaldos sin cifrar">
          El servidor no tiene configurada BACKUP_CLAVE: los respaldos nuevos se guardan legibles.
        </Alert>
      )}

      {respaldos.length === 0 ? (
        <EmptyState
          title="Todavía no hay respaldos"
          description="Creá el primero para tener una copia de seguridad de la base."
          action={<Button onClick={crear} isLoading={creando}>Crear respaldo</Button>}
        />
      ) : (
        <Card>
          <Table>
            <thead>
              <TableRow>
                <TableCell isHeader>Fecha</TableCell>
                <TableCell isHeader>Tipo</TableCell>
                <TableCell isHeader>Creado por</TableCell>
                <TableCell isHeader>Contenido</TableCell>
                <TableCell isHeader>Tamaño</TableCell>
                <TableCell isHeader>Acciones</TableCell>
              </TableRow>
            </thead>
            <tbody>
              {respaldos.map((r) => {
                const tipo = TIPOS[r.tipo] ?? TIPOS.consola;
                return (
                  <TableRow key={r.nombre}>
                    <TableCell>
                      <div style={{ fontWeight: 500 }}>{fechaHora(r.fecha)}</div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--color-text-soft)' }}>{haceCuanto(r.fecha)}</div>
                    </TableCell>
                    <TableCell><Badge variant={tipo.variante}>{tipo.texto}</Badge></TableCell>
                    <TableCell>{r.autor?.email ?? (r.tipo === 'automatico' ? 'Sistema' : '—')}</TableCell>
                    <TableCell>
                      {r.documentos != null ? `${numero(r.documentos)} registros · ${r.colecciones} colecciones` : '—'}
                    </TableCell>
                    <TableCell>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                        {r.cifrado
                          ? <Lock size={14} aria-label="Cifrado" style={{ color: 'var(--color-success)' }} />
                          : <LockOpen size={14} aria-label="Sin cifrar" style={{ color: 'var(--color-warning)' }} />}
                        {tamano(r.tamano)}
                      </span>
                    </TableCell>
                    <TableCell>
                      <Button variant="ghost" size="sm" title="Descargar" aria-label={`Descargar respaldo del ${fechaHora(r.fecha)}`}
                        onClick={() => descargar(r)} isLoading={descargando === r.nombre}>
                        <Download size={16} />
                      </Button>
                      <Button variant="ghost" size="sm" title="Restaurar" aria-label={`Restaurar respaldo del ${fechaHora(r.fecha)}`}
                        className="text-danger" onClick={() => abrirRestaurar(r)}>
                        <RotateCcw size={16} />
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </tbody>
          </Table>
        </Card>
      )}

      <Modal
        isOpen={!!aRestaurar}
        onClose={cerrarRestaurar}
        title="Restaurar respaldo"
        footer={(
          <>
            <Button variant="ghost" onClick={cerrarRestaurar} disabled={restaurando}>Cancelar</Button>
            <Button variant="danger" onClick={restaurar} isLoading={restaurando} disabled={confirmacion !== CONFIRMACION}>
              <RotateCcw size={16} /> Restaurar
            </Button>
          </>
        )}
      >
        {aRestaurar && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {errorModal && <Alert variant="error">{errorModal}</Alert>}
            <Alert variant="warning" title="Esto reemplaza los datos actuales de toda la plataforma">
              La base vuelve al estado del <strong>{fechaHora(aRestaurar.fecha)}</strong>: se pierde lo que se haya
              cargado después, para todos los mayoristas y agencias.
            </Alert>
            <div style={{ display: 'flex', gap: '0.625rem', alignItems: 'flex-start', fontSize: '0.875rem', color: 'var(--color-text-soft)' }}>
              <ShieldCheck size={18} style={{ flexShrink: 0, color: 'var(--color-success)' }} />
              <span>
                Antes de restaurar se guarda automáticamente un respaldo del estado actual, por si necesitás volver.
                La auditoría y las sesiones cerradas no se modifican.
              </span>
            </div>
            <Input
              label={`Para confirmar, escribí ${CONFIRMACION}`}
              value={confirmacion}
              onChange={(e) => setConfirmacion(e.target.value.toUpperCase())}
              placeholder={CONFIRMACION}
              autoComplete="off"
              disabled={restaurando}
            />
          </div>
        )}
      </Modal>
    </div>
  );
};
