const en = {
  signInTitle: "Your numbers and their queues",
  signInText: "Type the admin token of your wuzapi server. It is WUZAPI_ADMIN_TOKEN in its settings.",
  adminToken: "Admin token",
  signIn: "Sign in",
  signOut: "Sign out",
  wrongToken: "That is not the admin token of this wuzapi server. Copy WUZAPI_ADMIN_TOKEN again.",
  loading: "Loading your numbers",
  noAnswer: "The guard did not answer. Check that it is running, then try again.",
  stale: (time: string) => `The guard stopped answering. This is how things were at ${time}.`,
  tryAgain: "Try again",
  numbers: "Numbers",
  addNumber: "Add a number",
  name: "Name",
  nameExample: "Shop",
  add: "Add",
  cancel: "Cancel",
  noNumbersTitle: "No numbers yet",
  noNumbersText: "Add one, then link it to the WhatsApp on your phone.",
  notFound: "This number is not on your wuzapi server anymore.",
  back: "All numbers",
  connected: "Connected",
  offline: "Offline",
  offlineText: "This number lost its connection. The guard tries to bring it back for a day.",
  stopped: "Disconnected",
  stoppedText: "This number is disconnected, and stays that way until you connect it.",
  notPaired: "Not linked",
  loggedOutText: "This number is not linked to its phone anymore. Link it again below.",
  nothingLeaves: "Meanwhile, nothing goes out.",
  throughBackup: (name: string) => `Meanwhile, new messages go out from ${name}.`,
  borrows: (name: string) => `Its messages go out from ${name} until you link a phone.`,
  connectAgain: "Connect again",
  waitingCount: (n: number) => (n === 1 ? "1 waiting" : `${n} waiting`),

  pairTitle: "Link your phone",
  pairSteps: "On your phone, open WhatsApp, go to Linked devices and tap Link a device.",
  pairRisk:
    "WhatsApp does not support this kind of link and can block a number. The guard lowers that risk. It can't remove it.",
  showQr: "Show the QR code",
  qrAlt: "QR code to link this number",
  qrLoading: "Asking WhatsApp for a code",
  qrExpired: "The code expired. WhatsApp only keeps it for about two minutes.",
  qrStuck:
    "WhatsApp did not send a code. Your wuzapi may be out of date: update it, then try again.",
  newQr: "Show a new one",
  or: "No camera? Use a code instead.",
  phone: "Phone number",
  phoneHelp: "With the country code, digits only.",
  getCode: "Get a code",
  codeText: "Type this code on your phone, in Link with phone number instead:",

  queueTitle: "Waiting to go out",
  queueEmpty: (min: number, max: number) =>
    `Nobody is waiting. Messages to people who haven't written in the last 24 hours show up here and leave one person at a time, ${min} to ${max} minutes apart.`,
  queueOff: "The queue is off, so every message goes out at once.",
  queueQuiet: (from: string, to: string) =>
    `From ${from} to ${to} they wait here, and start to leave at ${to}.`,
  sendingNow: "now",
  later: "later",
  cancelMessage: "Cancel",
  newPeople: (used: number, limit: number) => `${used} of ${limit} new people today`,
  restrictedNow: "Restricted",
  restrictedText: (date: string) =>
    `WhatsApp restricted this number on ${date}. The guard keeps it disconnected, because coming back too soon makes it worse. When WhatsApp works on the phone again, connect it here.`,
  restricted: (date: string) =>
    `WhatsApp restricted this number on ${date}. Its daily limit went back to the start and grows again from there.`,

  repliesOnly: "Replies only",
  repliesOnlyText: (until: string | null) =>
    `WhatsApp won't let this number write first to people ${until ? `until ${until}` : "for now, and didn't say until when"}. It still gets messages, and can answer anyone who wrote in the last 24 hours.`,
  othersWait: "The other messages wait here.",
  othersLeave: (name: string) => `The other messages go out from ${name}.`,
  lockOver:
    "The guard notices when this ends. If your phone already lets you write to new people, connect the number again.",

  testTitle: "Send a message",
  message: "Message",
  send: "Send",
  sent: "Sent.",
  leavesAt: (time: string) => `In the queue. It leaves at about ${time}.`,
  leavesLater: "In the queue. It leaves when WhatsApp lets this number write first again.",
  fromNumber: (name: string) => `From ${name}`,
  askedBy: (name: string) => `Asked by ${name}`,
  removedNumber: "a number you removed",

  backupTitle: "Backup number",
  backupText:
    "When this number can't send, its messages go out from the backup. They follow the backup's queue and daily limit, and people see the backup's number.",
  backupLabel: "Send from",
  backupNone: "No backup",
  backupEmpty: "Add another number, and it can send for this one.",
  backupOut: (name: string) => `${name} has no connection now, so it can't send for this number.`,
  backupLocked: (name: string) => `${name} can only answer people now, so it can't send for this number.`,

  rulesTitle: "Sending rules",
  age: "How long has this number been in use?",
  ageNew: "Just got it",
  ageWeeks: "A few weeks",
  ageEstablished: "More than a month",
  limitTitle: "New people per day",
  limitAuto: (n: number) => `Automatic: ${n} today`,
  limitOwn: "My own limit",
  limitWarning: (n: number) =>
    `More than the ${n} we suggest. Writing to many strangers is what gets numbers blocked.`,
  paced: "Space out messages to people who haven't written in 24 hours",
  pacedOff: "Off: many messages at once is the other thing that gets numbers blocked.",
  gap: "Minutes between two people",
  from: "From",
  to: "to",
  quiet: "Quiet hours",
  quietText: "Replies to people who wrote in the last 24 hours and urgent messages still go out. The rest wait.",
  quietError: "The two hours can't be the same.",
  typing: 'Show "typing..." before a message that waited',
  save: "Save",
  saved: "Saved.",
  gapError: "The first number can't be bigger than the second.",
  rangeError: (min: number, max: number) => `Use a whole number from ${min} to ${max}.`,

  recentTitle: "Lately",
  recentEmpty: "Messages that went through the queue show up here for 7 days, without their text.",
  statuses: {
    sent: "Sent",
    failed: "Not sent",
    unknown: "May have arrived",
    canceled: "Canceled",
    queued: "Waiting",
    sending: "Sending",
  },
  unknownText: "wuzapi stopped answering halfway. Check the chat before you send it again.",

  appsTitle: "Connect an app",
  appsText: "Use the guard's address where the app asks for wuzapi's, with this token.",
  address: "Address",
  token: "Token",
  copy: "Copy",
  copied: "Copied",
  show: "Show",
  hide: "Hide",

  logOut: "Unlink the phone",
  logOutText: "Messages stop until you link a phone again.",
  remove: "Remove this number",
  removeText: "Deletes it from wuzapi, with its link, its saved chats and its token.",
  removeBackup: (names: string) =>
    `It is the backup of ${names}. What they have waiting here will not be sent.`,
  confirmLogOut: "Unlink",
  confirmRemove: "Remove",
  keep: "Keep it",

  deafTitle: "The guard can't hear replies yet",
  deafText:
    "Until it does, answers wait in the queue like any other message. Start wuzapi with this setting:",
  deafNumber:
    "This number doesn't report the messages it gets, so answers wait like any other message. Add Message to its events in wuzapi.",
  failed: "That didn't work. Try again.",
};

type Text = typeof en;

const pt: Text = {
  signInTitle: "Seus números e as filas deles",
  signInText:
    "Digite o token de admin do seu servidor wuzapi. É o WUZAPI_ADMIN_TOKEN na configuração dele.",
  adminToken: "Token de admin",
  signIn: "Entrar",
  signOut: "Sair",
  wrongToken: "Esse não é o token de admin deste servidor wuzapi. Copie o WUZAPI_ADMIN_TOKEN de novo.",
  loading: "Carregando seus números",
  noAnswer: "O guard não respondeu. Veja se ele está rodando e tente de novo.",
  stale: (time) => `O guard parou de responder. Era assim que estava às ${time}.`,
  tryAgain: "Tentar de novo",
  numbers: "Números",
  addNumber: "Adicionar número",
  name: "Nome",
  nameExample: "Loja",
  add: "Adicionar",
  cancel: "Cancelar",
  noNumbersTitle: "Nenhum número ainda",
  noNumbersText: "Adicione um e conecte ao WhatsApp do seu celular.",
  notFound: "Este número não está mais no seu servidor wuzapi.",
  back: "Todos os números",
  connected: "Conectado",
  offline: "Sem conexão",
  offlineText: "Este número perdeu a conexão. O guard fica um dia tentando reconectar.",
  stopped: "Desconectado",
  stoppedText: "Este número está desconectado e só volta quando você conectar.",
  notPaired: "Sem celular",
  loggedOutText: "Este número não está mais conectado ao celular. Conecte de novo aqui embaixo.",
  nothingLeaves: "Enquanto isso, nada sai.",
  throughBackup: (name) => `Enquanto isso, as mensagens novas saem por ${name}.`,
  borrows: (name) => `As mensagens dele saem por ${name} até você conectar um celular.`,
  connectAgain: "Conectar de novo",
  waitingCount: (n) => (n === 1 ? "1 na fila" : `${n} na fila`),

  pairTitle: "Conecte seu celular",
  pairSteps:
    "No celular, abra o WhatsApp, entre em Dispositivos conectados e toque em Conectar dispositivo.",
  pairRisk:
    "O WhatsApp não dá suporte a esse tipo de conexão e pode bloquear o número. O guard diminui esse risco, mas não acaba com ele.",
  showQr: "Mostrar o QR code",
  qrAlt: "QR code para conectar este número",
  qrLoading: "Pedindo um código ao WhatsApp",
  qrExpired: "O código venceu. O WhatsApp só deixa ele no ar por uns dois minutos.",
  qrStuck:
    "O WhatsApp não mandou o código. Seu wuzapi pode estar desatualizado: atualize e tente de novo.",
  newQr: "Mostrar outro",
  or: "Sem câmera? Use um código.",
  phone: "Número do celular",
  phoneHelp: "Com o código do país, só os dígitos.",
  getCode: "Gerar código",
  codeText: "Digite este código no celular, em Conectar com número de telefone:",

  queueTitle: "Na fila",
  queueEmpty: (min, max) =>
    `Ninguém esperando. Mensagens para quem não escreveu nas últimas 24 horas aparecem aqui e saem uma pessoa por vez, com ${min} a ${max} minutos entre elas.`,
  queueOff: "A fila está desligada, então toda mensagem sai na hora.",
  queueQuiet: (from, to) => `Das ${from} às ${to} elas esperam aqui e começam a sair às ${to}.`,
  sendingNow: "agora",
  later: "depois",
  cancelMessage: "Cancelar",
  newPeople: (used, limit) => `${used} de ${limit} pessoas novas hoje`,
  restrictedNow: "Restrito",
  restrictedText: (date) =>
    `O WhatsApp restringiu este número em ${date}. O guard deixa ele desconectado, porque voltar cedo demais piora a situação. Quando o WhatsApp funcionar de novo no celular, conecte por aqui.`,
  restricted: (date) =>
    `O WhatsApp restringiu este número em ${date}. O limite diário voltou ao começo e cresce de novo a partir daí.`,

  repliesOnly: "Só responde",
  repliesOnlyText: (until) =>
    `O WhatsApp não deixa este número iniciar conversas ${until ? `até ${until}` : "por enquanto e não disse até quando"}. Ele continua recebendo mensagens e pode responder a quem escreveu nas últimas 24 horas.`,
  othersWait: "As outras mensagens esperam aqui.",
  othersLeave: (name) => `As outras mensagens saem por ${name}.`,
  lockOver:
    "O guard percebe quando isso acabar. Se o seu celular já deixa iniciar conversas, conecte o número de novo.",

  testTitle: "Mandar uma mensagem",
  message: "Mensagem",
  send: "Enviar",
  sent: "Enviada.",
  leavesAt: (time) => `Entrou na fila. Sai por volta das ${time}.`,
  leavesLater: "Entrou na fila. Sai quando o WhatsApp deixar este número iniciar conversas de novo.",
  fromNumber: (name) => `Por ${name}`,
  askedBy: (name) => `A pedido de ${name}`,
  removedNumber: "um número que você removeu",

  backupTitle: "Número reserva",
  backupText:
    "Quando este número não consegue enviar, as mensagens dele saem pelo reserva. Elas seguem a fila e o limite diário do reserva, e quem recebe vê o número reserva.",
  backupLabel: "Enviar por",
  backupNone: "Sem reserva",
  backupEmpty: "Adicione outro número e ele poderá enviar no lugar deste.",
  backupOut: (name) => `${name} está sem conexão agora, então não consegue enviar no lugar deste número.`,
  backupLocked: (name) => `${name} só pode responder agora, então não consegue enviar no lugar deste número.`,

  rulesTitle: "Regras de envio",
  age: "Há quanto tempo este número é usado?",
  ageNew: "Acabei de comprar",
  ageWeeks: "Algumas semanas",
  ageEstablished: "Mais de um mês",
  limitTitle: "Pessoas novas por dia",
  limitAuto: (n) => `Automático: ${n} hoje`,
  limitOwn: "Meu próprio limite",
  limitWarning: (n) =>
    `Acima dos ${n} que sugerimos. Escrever para muitos desconhecidos é o que faz um número ser bloqueado.`,
  paced: "Espaçar as mensagens para quem não escreveu nas últimas 24 horas",
  pacedOff: "Desligado: muita mensagem de uma vez também faz um número ser bloqueado.",
  gap: "Minutos entre uma pessoa e outra",
  from: "De",
  to: "a",
  quiet: "Horário de silêncio",
  quietText: "Respostas a quem escreveu nas últimas 24 horas e mensagens urgentes continuam saindo. O resto espera.",
  quietError: "Os dois horários não podem ser iguais.",
  typing: 'Mostrar "digitando..." antes de uma mensagem que esperou',
  save: "Salvar",
  saved: "Salvo.",
  gapError: "O primeiro número não pode ser maior que o segundo.",
  rangeError: (min, max) => `Use um número inteiro de ${min} a ${max}.`,

  recentTitle: "Últimas",
  recentEmpty: "O que passou pela fila fica aqui por 7 dias, sem o texto.",
  statuses: {
    sent: "Enviada",
    failed: "Não saiu",
    unknown: "Pode ter chegado",
    canceled: "Cancelada",
    queued: "Na fila",
    sending: "Enviando",
  },
  unknownText: "O wuzapi parou de responder no meio. Olhe a conversa antes de mandar de novo.",

  appsTitle: "Conectar um app",
  appsText: "Use o endereço do guard onde o app pede o do wuzapi, com este token.",
  address: "Endereço",
  token: "Token",
  copy: "Copiar",
  copied: "Copiado",
  show: "Mostrar",
  hide: "Esconder",

  logOut: "Desconectar o celular",
  logOutText: "As mensagens param até você conectar um celular de novo.",
  remove: "Remover este número",
  removeText: "Apaga o número do wuzapi, com a conexão, as conversas salvas e o token.",
  removeBackup: (names) =>
    `Ele é o reserva de ${names}. O que esses números têm na fila aqui não será enviado.`,
  confirmLogOut: "Desconectar",
  confirmRemove: "Remover",
  keep: "Deixar como está",

  deafTitle: "O guard ainda não ouve as respostas",
  deafText:
    "Enquanto isso, quem responde espera na fila como todo mundo. Inicie o wuzapi com esta configuração:",
  deafNumber:
    "Este número não avisa quando recebe mensagens, então as respostas esperam como as outras. Adicione Message aos eventos dele no wuzapi.",
  failed: "Não deu certo. Tente de novo.",
};

const language = navigator.languages.find((tag) => /^(pt|en)\b/i.test(tag)) ?? "en";
export const locale = language.toLowerCase().startsWith("pt") ? "pt-BR" : language;
export const t: Text = locale === "pt-BR" ? pt : en;

const clock = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
const dayClock = new Intl.DateTimeFormat(locale, {
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const day = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long" });

/** "10:20" today, "Tue 10:20" on any other day. */
export const timeOf = (at: number): string =>
  (new Date(at).toDateString() === new Date().toDateString() ? clock : dayClock).format(at);
export const dateOf = (at: number): string => day.format(at);
/** A weekday says enough for this week only. */
export const untilOf = (at: number): string =>
  at - Date.now() < 6 * 86_400_000 ? timeOf(at) : dateOf(at);

export function phoneOf(address: string): string {
  const digits = address.split(/[:@]/)[0]!.replace(/\D/g, "");
  if (address.includes("@lid") || !digits) return address;
  const brazil = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(digits);
  return brazil ? `+55 ${brazil[1]} ${brazil[2]}-${brazil[3]}` : `+${digits}`;
}
