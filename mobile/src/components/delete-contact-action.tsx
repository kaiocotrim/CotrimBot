import { useRef, useState } from 'react';
import { Modal, Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useAccount } from '../lib/session';
import { Button, ErrorNotice, Field, Icon, colors } from './ui';

export function DeleteContactAction({ id, entire = false }: { id: number; entire?: boolean }) {
  const { account } = useAccount();
  const [visible, setVisible] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const title = entire ? 'Apagar contato' : 'Apagar conversa';
  function close() { if (!lock.current) setVisible(false); }
  async function erase() {
    if (!account || lock.current || confirmation !== 'excluir') return;
    lock.current = true;
    setBusy(true);
    try {
      await account.api.eraseContact(id, entire, confirmation);
      setVisible(false);
      router.replace('/');
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Falha ao apagar.'); }
    finally { lock.current = false; setBusy(false); }
  }
  return <>
    <Pressable accessibilityRole="button" onPress={() => { setConfirmation(''); setError(''); setVisible(true); }}
      style={{ flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 8, padding: 14, borderRadius: 12, backgroundColor: '#371c22' }}>
      <Icon name="trash" color="#ff999f" /><Text style={{ color: '#ff999f' }}>{title}</Text>
    </Pressable>
    <Modal visible={visible} transparent onRequestClose={close}>
      <View style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: '#0009' }}>
        <View style={{ backgroundColor: '#242429', padding: 20, gap: 12, borderRadius: 16 }}>
          <Text accessibilityRole="header" style={{ color: colors.text, fontSize: 20 }}>{title}</Text>
          <Text style={{ color: colors.text }}>{entire ? 'Este contato e todo o seu histórico de conversas, mensagens, mídias e informações associadas serão excluídos permanentemente.' : 'Todas as mensagens, mídias e o histórico de atendimento desta conversa serão excluídos permanentemente. O contato permanecerá cadastrado.'}</Text>
          <Text style={{ color: colors.text }}>Esta ação não poderá ser desfeita.</Text>
          <Text style={{ color: colors.text }}>{'Digite "excluir" para confirmar.'}</Text>
          <Field value={confirmation} autoCapitalize="none" autoCorrect={false} editable={!busy} onChangeText={setConfirmation} />
          <ErrorNotice message={error} />
          <Button label="Cancelar" secondary disabled={busy} onPress={close} />
          <Button label={title} busy={busy} disabled={confirmation !== 'excluir'} onPress={() => void erase()} />
        </View>
      </View>
    </Modal>
  </>;
}
