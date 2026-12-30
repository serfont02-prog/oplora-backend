// ⭐ Ejecuta en orden las tareas con la misma clave (p. ej. dos toques seguidos en «Enviar reto»):
// la segunda espera a que acabe la primera y así ve lo que ha guardado.
const colas = new Map<string, Promise<unknown>>();

export async function enSerie<T>(clave: string, tarea: () => Promise<T>): Promise<T> {
  const anterior = colas.get(clave) ?? Promise.resolve();
  const esta = anterior.catch(() => null).then(tarea);
  const cola = esta.catch(() => null);
  colas.set(clave, cola);
  try {
    return await esta;
  } finally {
    if (colas.get(clave) === cola) colas.delete(clave);
  }
}
