import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import './index.css';
import { applyTheme } from './theme';
import { getToken } from './api';
import { ToastProvider } from './ui';
import Layout from './Layout';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Products from './pages/Products';
import ProductForm from './pages/ProductForm';
import Stock from './pages/Stock';
import Receipts, { ReceiptForm } from './pages/Receipts';
import Sales from './pages/Sales';
import Pos from './pages/Pos';
import Consignment from './pages/Consignment';
import Categories from './pages/Categories';
import Stats from './pages/Stats';
import Orders from './pages/Orders';
import Customers from './pages/Customers';
import ShopSettings from './pages/ShopSettings';
import Chats from './pages/Chats';
import Reviews from './pages/Reviews';
import Wildberries from './pages/Wildberries';
import VkCommunities from './pages/VkCommunities';
import PromoCodes from './pages/PromoCodes';
import Prices from './pages/Prices';
import Labels from './pages/Labels';
import { Warehouses, Channels, Counterparties } from './pages/Refs';
import SettingsPage from './pages/Settings';
import Help from './pages/Help';

// Защита от «белого экрана»: вместо пустой страницы показываем ошибку
class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { console.error('Страница упала:', error, info); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="mx-auto max-w-xl p-6">
        <div className="card p-6">
          <h2 className="mb-2 text-lg font-semibold text-rose-600">Страница не открылась</h2>
          <p className="mb-3 text-sm text-slate-600">Произошла ошибка — обновите страницу или вернитесь в меню. Данные не потеряны.</p>
          <pre className="mb-4 max-h-40 overflow-auto rounded-lg bg-slate-50 p-3 text-xs text-slate-500">{String((this.state.error && this.state.error.message) || this.state.error)}</pre>
          <button className="rounded-lg bg-indigo-600 px-4 py-2 text-sm text-white" onClick={() => window.location.reload()}>Обновить</button>
        </div>
      </div>
    );
  }
}

const Private = ({ children }) => (getToken() ? children : <Navigate to="/login" replace />);

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ToastProvider>
      <BrowserRouter basename="/admin">
        <ErrorBoundary><Routes>
          <Route path="/login" element={<Login />} />
          <Route element={<Private><Layout /></Private>}>
            <Route index element={<Dashboard />} />
            <Route path="pos" element={<Pos />} />
            <Route path="sales" element={<Sales />} />
            <Route path="consignment" element={<Consignment />} />
            <Route path="products" element={<Products />} />
            <Route path="products/new" element={<ProductForm />} />
            <Route path="categories" element={<Categories />} />
            <Route path="stats" element={<Stats />} />
            <Route path="orders" element={<Orders />} />
            <Route path="customers" element={<Customers />} />
            <Route path="chats" element={<Chats />} />
            <Route path="reviews" element={<Reviews />} />
            <Route path="promo" element={<PromoCodes />} />
            <Route path="wildberries" element={<Wildberries />} />
            <Route path="vk" element={<VkCommunities />} />
            <Route path="prices" element={<Prices />} />
            <Route path="shop-settings" element={<ShopSettings />} />
            <Route path="products/:id" element={<ProductForm />} />
            <Route path="stock" element={<Stock />} />
            <Route path="receipts" element={<Receipts />} />
            <Route path="receipts/new" element={<ReceiptForm />} />
            <Route path="labels" element={<Labels />} />
            <Route path="warehouses" element={<Warehouses />} />
            <Route path="channels" element={<Channels />} />
            <Route path="counterparties" element={<Counterparties />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="help" element={<Help />} />
            <Route path="help/:id" element={<Help />} />
            <Route path="*" element={<Navigate to="/" />} />
          </Route>
        </Routes></ErrorBoundary>
      </BrowserRouter>
    </ToastProvider>
  </React.StrictMode>
);

applyTheme();
