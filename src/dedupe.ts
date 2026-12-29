/**
 * Registro em memória dos `x-github-delivery` já vistos.
 *
 * O GitHub reenvia uma entrega quando não recebe 2xy rápido (ou quando alguém
 * clica em "redeliver"). Sem dedupe, cada reenvio dispararia outra revisão
 * completa — com chamada de LLM — para o mesmo evento.
 *
 * É um LRU limitado: quando enche, esquece o id mais antigo. O estado morre
 * com o processo; um reenvio após restart pode ser processado de novo, o que é
 * inofensivo porque o comentário é idempotente (atualiza, nunca duplica).
 */
export interface DeliveryRegistry {
  /**
   * Registra o id e diz se ele **já** tinha sido visto. `true` = reenvio,
   * ignore. Id vazio nunca conta como duplicado (não há o que deduplicar).
   */
  seen(id: string): boolean;
  /** Quantos ids estão na memória agora. */
  readonly size: number;
}

export const DEFAULT_DELIVERY_CAPACITY = 10_000;

export function createDeliveryRegistry(capacity = DEFAULT_DELIVERY_CAPACITY): DeliveryRegistry {
  // Map preserva a ordem de inserção: a primeira chave é a mais antiga.
  const ids = new Map<string, true>();

  return {
    seen(id: string): boolean {
      if (id === "") {
        return false;
      }
      if (ids.has(id)) {
        // Reenvio: renova a posição para o id continuar vivo por mais tempo.
        ids.delete(id);
        ids.set(id, true);
        return true;
      }
      ids.set(id, true);
      if (ids.size > capacity) {
        const oldest = ids.keys().next().value;
        if (oldest !== undefined) {
          ids.delete(oldest);
        }
      }
      return false;
    },

    get size(): number {
      return ids.size;
    },
  };
}
