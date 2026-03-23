const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const Datastore = require('@seald-io/nedb');
const bcrypt = require('bcryptjs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Bazy danych
const usersDB = new Datastore({ filename: path.join(__dirname, 'users.db'), autoload: true });
const friendsDB = new Datastore({ filename: path.join(__dirname, 'friends.db'), autoload: true });

app.use(express.static(path.join(__dirname, 'public')));

let onlineUsers = {}; // socket.id -> {username, userId}

io.on('connection', (socket) => {
    
    // --- AUTORYZACJA ---
    socket.on('auth', async (data) => {
        const { type, username, password } = data;
        if (!username || !password) return;

        usersDB.findOne({ username }, async (err, user) => {
            if (type === 'register') {
                if (user) return socket.emit('auth-error', 'Użytkownik już istnieje');
                const hashedPassword = await bcrypt.hash(password, 10);
                // Nowy użytkownik dostaje domyślny styl
                usersDB.insert({ username, password: hashedPassword, premium: 'default' }, (err, newUser) => {
                    loginSuccess(newUser);
                });
            } else {
                if (!user || !(await bcrypt.compare(password, user.password))) {
                    return socket.emit('auth-error', 'Błędne dane logowania');
                }
                loginSuccess(user);
            }
        });

        function loginSuccess(user) {
            onlineUsers[socket.id] = { username: user.username, id: user._id, premium: user.premium };
            socket.emit('auth-success', { username: user.username, id: user._id, premium: user.premium });
            console.log(`✅ ${user.username} (Premium: ${user.premium}) wszedł do gry`);
            broadcastUpdate();
        }
    });

    // --- KODY PREMIUM ---
    socket.on('redeem-code', (code) => {
        const me = onlineUsers[socket.id];
        if(!me) return;

        let newStatus = '';
        if (code === 'GOLD-COLOR') newStatus = 'gold';
        if (code === 'RESET') newStatus = 'default';

        if(newStatus) {
            usersDB.update({ _id: me.id }, { $set: { premium: newStatus } }, {}, () => {
                onlineUsers[socket.id].premium = newStatus;
                socket.emit('premium-update', newStatus);
                console.log(`🏆 ${me.username} zmienił styl na ${newStatus}`);
                broadcastUpdate(); // Aktualizujemy wygląd u znajomych
            });
        } else {
            socket.emit('auth-error', 'Błędny kod Premium');
        }
    });

    // --- ZNAJOMI (Bez zmian) ---
    socket.on('add-friend', (targetName) => {
        const me = onlineUsers[socket.id];
        if(!me || me.username === targetName) return;
        usersDB.findOne({ username: targetName }, (err, targetUser) => {
            if (!targetUser) return;
            friendsDB.findOne({ $or: [ { user1: me.id, user2: targetUser._id }, { user1: targetUser._id, user2: me.id } ] }, (err, exists) => {
                if (exists) return;
                friendsDB.insert({ user1: me.id, user2: targetUser._id, status: 'pending', sender: me.username }, () => broadcastUpdate());
            });
        });
    });

    socket.on('accept-friend', (friendName) => {
        const me = onlineUsers[socket.id];
        usersDB.findOne({ username: friendName }, (err, friend) => {
            if (!friend) return;
            friendsDB.update({ $or: [{ user1: me.id, user2: friend._id }, { user1: friend._id, user2: me.id }] }, { $set: { status: 'accepted' } }, {}, () => broadcastUpdate() );
        });
    });

    // --- SYGNAŁY P2P ---
    socket.on('signal', (data) => {
        const targetSocket = Object.keys(onlineUsers).find(id => onlineUsers[id].username === data.to);
        if (targetSocket) {
            io.to(targetSocket).emit('signal', { signal: data.signal, from: onlineUsers[socket.id].username });
        }
    });

    function broadcastUpdate() {
        Object.keys(onlineUsers).forEach(socketId => {
            const userId = onlineUsers[socketId].id;
            friendsDB.find({ $or: [{ user1: userId }, { user2: userId }] }, (err, relations) => {
                const friendIds = relations.map(r => r.user1 === userId ? r.user2 : r.user1);
                usersDB.find({ _id: { $in: friendIds } }, (err, friends) => {
                    const list = friends.map(f => {
                        const rel = relations.find(r => r.user1 === f._id || r.user2 === f._id);
                        const friendOnline = Object.values(onlineUsers).find(u => u.id === f._id);
                        return {
                            username: f.username,
                            status: rel.status,
                            sender: rel.sender,
                            isOnline: !!friendOnline,
                            premium: friendOnline ? friendOnline.premium : 'default' // Przekazujemy styl znajomego
                        };
                    });
                    io.to(socketId).emit('friend-list', list);
                });
            });
        });
    }

    socket.on('disconnect', () => { delete onlineUsers[socket.id]; broadcastUpdate(); });
});

server.listen(3000, () => console.log('🚀 Serwer Premium P2P gotowy na http://localhost:3000'));