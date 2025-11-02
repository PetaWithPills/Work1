const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// --- Хранилище данных на сервере ---
/**
 * @type {Map<string, {username: string, room: string, isAdmin: boolean}>}
 * Ключ: socket.id
 * Значение: {username, room, isAdmin}
 */
const users = new Map();

/**
 * @type {Map<string, {creatorId: string, users: Set<string>}>}
 * Ключ: roomName
 * Значение: {creatorId, users: Set<socket.id>}
 */
const rooms = new Map();

// --- Вспомогательные функции ---

/**
 * Отправляет обновленный список пользователей в комнату.
 * @param {string} roomName
 */
function updateRoomUsers(roomName) {
    // Получаем socket.ids в комнате
    const socketsInRoom = io.sockets.adapter.rooms.get(roomName) || new Set();
    
    const userList = Array.from(socketsInRoom).map(socketId => {
        const user = users.get(socketId);
        return user ? { username: user.username, isAdmin: user.isAdmin } : null;
    }).filter(u => u !== null);

    io.to(roomName).emit('roomUsers', userList);
}

/**
 * Отправляет уведомление в комнату.
 * @param {string} roomName
 * @param {string} type - 'join', 'leave', 'kick', 'system'
 * @param {string} text - Текст уведомления
 */
function sendNotification(roomName, type, text) {
    const timestamp = new Date().toLocaleTimeString();
    io.to(roomName).emit('notification', { type, text, time: timestamp });
}

// --- Маршрут для отдачи клиента ---
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// --- Обработка соединений Socket.IO ---
io.on('connection', (socket) => {
    
    // 1. Присоединение к комнате / Создание
    socket.on('joinRoom', ({ username, roomName }) => {
        roomName = roomName.trim();
        username = username.trim();

        if (!roomName || !username) return;

        // Если пользователь уже в комнате, ничего не делаем
        if (users.has(socket.id) && users.get(socket.id).room === roomName) return;

        // Выходим из старой комнаты (если была)
        const oldRoom = users.get(socket.id)?.room;
        if (oldRoom) {
            socket.leave(oldRoom);
            sendNotification(oldRoom, 'leave', `${users.get(socket.id).username} покинул комнату.`);
            users.delete(socket.id); // Удаляем старые данные
            
            // Проверка на удаление неактивной комнаты
            if (io.sockets.adapter.rooms.get(oldRoom)?.size === 0) {
                rooms.delete(oldRoom);
            }
            updateRoomUsers(oldRoom);
        }

        // Присоединяемся к новой
        socket.join(roomName);

        let isAdmin = false;

        if (!rooms.has(roomName)) {
            // Комната не существует -> Создаем и делаем админом
            rooms.set(roomName, { creatorId: socket.id, users: new Set([socket.id]) });
            isAdmin = true;
            sendNotification(roomName, 'system', `Комната '${roomName}' создана!`);
        } else {
            // Комната существует -> Добавляем пользователя
            rooms.get(roomName).users.add(socket.id);
            // Проверяем, является ли он создателем комнаты, если вдруг перезашел
            if (rooms.get(roomName).creatorId === socket.id) {
                 isAdmin = true;
            }
        }
        
        // Сохраняем данные пользователя
        users.set(socket.id, { username, room: roomName, isAdmin });

        // Уведомление о присоединении
        socket.to(roomName).emit('notification', {
            type: 'join',
            text: `${username} присоединился к комнате.`,
            time: new Date().toLocaleTimeString()
        });
        
        // Отправляем начальное сообщение только ему
        socket.emit('message', {
            username: 'Система', 
            content: `Добро пожаловать в '${roomName}'! Вы ${isAdmin ? 'являетесь админом.' : 'не являетесь админом.'}`, 
            time: new Date().toLocaleTimeString()
        });

        // Отправляем обновленный список пользователей
        updateRoomUsers(roomName);
    });

    // 2. Отправка обычного сообщения в комнату
    socket.on('sendMessage', (content) => {
        const user = users.get(socket.id);
        if (user) {
            const timestamp = new Date().toLocaleTimeString();
            // Отправляем всем в комнате, включая отправителя
            io.to(user.room).emit('message', {
                username: user.username,
                content: content,
                time: timestamp
            });
        }
    });

    // 3. Отправка приватного сообщения
    socket.on('privateMessage', ({ recipientName, content }) => {
        const sender = users.get(socket.id);
        if (!sender) return;

        // Ищем получателя в той же комнате
        const targetUserEntry = Array.from(users.entries()).find(
            ([id, user]) => user.room === sender.room && user.username === recipientName
        );

        if (targetUserEntry) {
            const recipientSocketId = targetUserEntry[0];
            const timestamp = new Date().toLocaleTimeString();

            const messageData = {
                username: sender.username,
                content: content,
                time: timestamp,
                isPrivate: true
            };

            // Отправляем получателю
            io.to(recipientSocketId).emit('message', {
                ...messageData,
                content: `(Личное от ${sender.username}): ${content}`
            });
            
            // Отправляем отправителю (для отображения в его ленте)
            if (recipientSocketId !== socket.id) {
                socket.emit('message', {
                    ...messageData,
                    content: `(Личное для ${recipientName}): ${content}`
                });
            }
            
        } else {
            // Уведомление об ошибке только отправителю
            socket.emit('message', {
                username: 'Система',
                content: `Ошибка: Пользователь '${recipientName}' не найден в этой комнате.`,
                time: new Date().toLocaleTimeString(),
                isError: true
            });
        }
    });

    // 4. Администрирование: Удаление пользователя (Kick)
    socket.on('kickUser', (userToKickName) => {
        const admin = users.get(socket.id);

        if (!admin || !admin.isAdmin) {
            socket.emit('message', { username: 'Система', content: 'У вас нет прав администратора.', time: new Date().toLocaleTimeString(), isError: true });
            return;
        }

        // Ищем пользователя для удаления в текущей комнате
        const targetUserEntry = Array.from(users.entries()).find(
            ([id, user]) => user.room === admin.room && user.username === userToKickName
        );
        
        if (targetUserEntry) {
            const [targetSocketId, targetUser] = targetUserEntry;
            const targetSocket = io.sockets.sockets.get(targetSocketId);
            
            if (targetSocket) {
                
                // Удаляем пользователя
                targetSocket.leave(admin.room);
                users.delete(targetSocketId);
                
                // Уведомление кикнутому пользователю
                targetSocket.emit('kicked', `Вы были удалены из комнаты '${admin.room}' администратором.`);
                
                // Уведомление всем остальным
                sendNotification(admin.room, 'kick', `${targetUser.username} был удален из комнаты.`);
                
                // Проверка на удаление неактивной комнаты
                if (io.sockets.adapter.rooms.get(admin.room)?.size === 0) {
                    rooms.delete(admin.room);
                }
                
                updateRoomUsers(admin.room);
                
            }
        } else {
             socket.emit('message', { username: 'Система', content: `Ошибка: Пользователь '${userToKickName}' не найден.`, time: new Date().toLocaleTimeString(), isError: true });
        }
    });


    // 5. Выход пользователя (Отключение)
    socket.on('disconnect', () => {
        const user = users.get(socket.id);
        if (user) {
            const roomName = user.room;
            
            sendNotification(roomName, 'leave', `${user.username} отключился.`);
            
            // Удаляем пользователя из хранилища
            users.delete(socket.id);
            
            // Проверка на удаление неактивной комнаты
            if (io.sockets.adapter.rooms.get(roomName)?.size === 0) {
                rooms.delete(roomName);
                sendNotification('system', 'system', `Комната '${roomName}' была удалена из-за отсутствия пользователей.`);
            }
            
            // Обновляем список пользователей
            updateRoomUsers(roomName);
        }
    });
});

const PORT = 3000;
server.listen(PORT, () => {
    console.log(`Сервер запущен на порту ${PORT}`);
});