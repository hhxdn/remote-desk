import { createRouter, createWebHistory } from 'vue-router';
import Home from './views/Home.vue';

// 路由懒加载：控制页体积较大，按需下载
export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'home', component: Home },
    { path: '/host', name: 'host', component: () => import('./views/Host.vue') },
    { path: '/control', name: 'control', component: () => import('./views/Control.vue') },
    { path: '/wall', name: 'wall', component: () => import('./views/Wall.vue') },
    { path: '/admin', name: 'admin', component: () => import('./views/Admin.vue') },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});