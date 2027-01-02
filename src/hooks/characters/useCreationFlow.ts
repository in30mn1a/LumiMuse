'use client';

import { useEffect, useRef, useState } from 'react';

/** 判断本次编辑的是不是刚刚新建的空白角色；只有它在离开时可以被自动清理。 */
export function useCreationFlow(id: string) {
  const [creationMarker] = useState(() => typeof window !== 'undefined'
    ? window.sessionStorage.getItem('lumimuse_new_character_id') : null);
  const cleanupEligibleRef = useRef<string | null>(null);
  const creationFlowEndedRef = useRef(false);

  useEffect(() => {
    // 将一次性创建标记转移到本次编辑流程；离开后再进入不能复用资格。
    if (creationMarker !== id) creationFlowEndedRef.current = true;
    cleanupEligibleRef.current = !creationFlowEndedRef.current && creationMarker === id ? id : null;
    if (window.sessionStorage.getItem('lumimuse_new_character_id') === id) {
      window.sessionStorage.removeItem('lumimuse_new_character_id');
    }
    return () => { cleanupEligibleRef.current = null; };
  }, [creationMarker, id]);

  const isCleanupEligible = () => cleanupEligibleRef.current === id;

  const endCreationFlow = () => {
    cleanupEligibleRef.current = null;
    creationFlowEndedRef.current = true;
  };

  return { isCleanupEligible, endCreationFlow };
}

export type CreationFlow = ReturnType<typeof useCreationFlow>;
